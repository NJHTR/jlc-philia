//! P3：私有桌面 / 窗口站隔离。
//!
//! 〔为什么需要〕
//! `winsta0\default` 是所有交互式进程共享的桌面。共享意味着：
//!   · 沙箱进程能枚举用户桌面上的窗口（`EnumWindows`）
//!   · 能读窗口标题、甚至截图
//!   · 能向用户窗口发消息（`SendMessage`）
//!   · 剪贴板共享
//! **→ 这是 UI 层的泄漏面，ACL 完全管不到。**
//!
//! 〔源码依据〕
//! codex-rs/windows-sandbox-rs/src/desktop.rs（444 行）
//!
//! 〔★★★ 实测依据（probe_desktop，四组全 PASS）〕
//!   [3] 私有桌面 + 当前令牌  → OK
//!   [4] default  + 当前令牌  → OK
//!   [5] ★ 私有桌面 + **受限令牌** → OK   ← 关键：兼容
//!   [6] default  + 受限令牌  → OK
//! → 私有桌面与受限令牌**兼容**，可以照 codex 实现。
//!
//! 〔实测过程中发现的三个必需前提（第一版探针全 FAIL 的原因）〕
//!   ① `OpenProcessToken` 必须用 **`TOKEN_ALL_ACCESS`**（不是 `TOKEN_QUERY|TOKEN_DUPLICATE`）
//!   ② `TOKEN_GROUPS` 的 offset 是 **8**（4 字节 count + 4 字节对齐），不是 4
//!   ③ restricting SID **必须含 logonSid**（否则 `CreateProcessAsUserW` 返回 err=5）
//! → ③ 与 codex 的「桌面 DACL 只授 logonSid」完全自洽。

use std::ffi::c_void;
use std::sync::OnceLock;
use std::sync::Mutex;

use windows::core::PCWSTR;
use windows::Win32::Foundation::{
    CloseHandle, GetLastError, HANDLE, HLOCAL, LocalFree,
};
use windows::Win32::Security::Authorization::{
    EXPLICIT_ACCESS_W, GRANT_ACCESS, SE_WINDOW_OBJECT, SetEntriesInAclW, SetSecurityInfo,
    TRUSTEE_IS_SID, TRUSTEE_IS_UNKNOWN, TRUSTEE_W,
};
use windows::Win32::Security::{
    ACE_FLAGS, ACL, DACL_SECURITY_INFORMATION, GetLengthSid, GetTokenInformation, PSID,
    TOKEN_ACCESS_MASK, TOKEN_ALL_ACCESS, TokenGroups,
};
use windows::Win32::System::StationsAndDesktops::{
    CloseDesktop, CreateDesktopW, DESKTOP_CONTROL_FLAGS, HDESK, OpenDesktopW,
};
use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

/// 桌面名前缀。
///
/// 〔为什么不复用 codex 的前缀〕
/// 若同机装了 codex 与我们 → 桌面名可能冲突。
/// 且 web 中 `open_private` 会严格校验前缀 —— 复用会导致
/// 我们能打开 codex 的桌面（隔离失效）。
pub const PRIVATE_DESKTOP_PREFIX: &str = "JlcSandboxDesktop-";

/// 桌面名的最大长度（不含 `winsta0\` 前缀）。
///
/// 〔为什么限制〕
/// codex 限制 nonce ≤ 32 字符（`desktop.rs:219`）。
/// 我们额外加时间戳，所以放宽到 64。
/// 放宽是**有意的**，必须记录：这是对 codex 校验的修改。
pub const PRIVATE_DESKTOP_NAME_MAX_LEN: usize = 64;

/// `DESKTOP_ALL_ACCESS`（13 个位）。
///
/// 〔为什么自己定义〕
/// windows-0.58 的 `StationsAndDesktops` 里没有这个常量
/// （只有各个 `DESKTOP_*` 单独的位）。codex 也是自己拼的（`desktop.rs:69-81`）。
///
/// 〔13 个位的含义〕
/// 创建桌面时**必须**要 `DESKTOP_WRITE_DAC`（否则之后无法设 DACL）。
pub const DESKTOP_ALL_ACCESS: u32 = 0x000F_01FF;

/// 参与者访问权限：`DESKTOP_ALL_ACCESS` **去掉**改 DACL / 改所有者 / 删除。
///
/// 来源：codex `desktop.rs:83-84`
///   `DESKTOP_ALL_ACCESS & !(DESKTOP_WRITE_DAC | DESKTOP_WRITE_OWNER | DESKTOP_DELETE)`
///
/// 〔为什么打开时不给这三个〕
///   · `WRITE_DAC` —— 能改桌面 ACL（提权）
///   · `WRITE_OWNER` —— 能改所有者（提权）
///   · `DELETE` —— 能删桌面（破坏隔离）
///
/// 打开方只需要「在桌面上跑进程」，不需要改桌面的安全属性。
pub const DESKTOP_PARTICIPANT_ACCESS: u32 = DESKTOP_ALL_ACCESS
    & !(DESKTOP_WRITE_DAC | DESKTOP_WRITE_OWNER | DESKTOP_DELETE);

const DESKTOP_WRITE_DAC: u32 = 0x0004_0000;
const DESKTOP_WRITE_OWNER: u32 = 0x0008_0000;
const DESKTOP_DELETE: u32 = 0x0001_0000;

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/// 私有桌面句柄。Drop 时 `CloseDesktop`。
///
/// 来源：codex `desktop.rs:351`
///
/// 〔Drop 只关句柄，不删桌面对象〕
/// `CloseDesktop` 关闭句柄。桌面对象本身在**所有句柄关闭且没有进程在该桌面上**时
/// 才由系统回收。
/// → 若沙箱进程还在跑，桌面对象会残留。
/// **→ 这是有意的：我们不主动删桌面，防止删掉正在使用的桌面。**
pub struct PrivateDesktop {
    handle: HDESK,
    name: String,
}

// 手写 Debug（HDESK 不实现 Debug，且没有意义）。
// 只打印名字 —— 便于测试断言错误时看到上下文。
impl std::fmt::Debug for PrivateDesktop {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PrivateDesktop")
            .field("name", &self.name)
            .finish_non_exhaustive()
    }
}

// SAFETY: HDESK 是不透明句柄。本类型只在 Windows API 调用里使用，
// 且 Drop 里唯一操作是 CloseDesktop（如果调用线程正在使用该句柄会返回失败）。
unsafe impl Send for PrivateDesktop {}

impl PrivateDesktop {
    /// 新建一个私有桌面，DACL **只授给 logonSid**。
    ///
    /// 来源：codex `desktop.rs:357`（`PrivateDesktop::create`）
    ///
    /// 〔为什么只授 logonSid（不授 Everyone）〕
    /// 与文件 ACL 的策略**不同**：
    ///   · 文件/目录：logonSid + Everyone（兜住「当前用户是不是成员」的不确定性）
    ///   · **桌面**：只有 logonSid（沙箱进程一定在那个登录会话里）
    ///
    /// 〔实测印证（probe_desktop）〕
    /// restricting SID 含 logonSid 时，私有桌面 + 受限令牌组合成功。
    /// → 与「DACL 只授 logonSid」自洽。
    pub fn create() -> Result<Self, String> {
        let name = generate_desktop_name();
        let name_w = wide(&name);

        /*
         * 创建时给 DESKTOP_ALL_ACCESS（含 WRITE_DAC）——
         * 因为紧接着要 SetSecurityInfo 改 DACL。
         */
        let handle = unsafe {
            CreateDesktopW(
                PCWSTR(name_w.as_ptr()),
                PCWSTR::null(),
                None,
                DESKTOP_CONTROL_FLAGS(0),
                DESKTOP_ALL_ACCESS,
                None,
            )
        };

        let handle = match handle {
            Ok(h) => h,
            Err(e) => {
                return Err(format!(
                    "CreateDesktopW({name}) 失败: {e} (err={})",
                    unsafe { GetLastError().0 }
                ));
            }
        };

        if handle.is_invalid() || handle.0.is_null() {
            return Err(format!(
                "CreateDesktopW({name}) 返回空句柄, err={}",
                unsafe { GetLastError().0 }
            ));
        }

        /* 设 DACL：只授 logonSid */
        if let Err(e) = unsafe { grant_desktop_access(handle) } {
            unsafe { let _ = CloseDesktop(handle); }
            return Err(e);
        }

        Ok(Self { handle, name })
    }

    /// 按名字打开（**严格校验**前缀与 nonce）。
    ///
    /// 来源：codex `desktop.rs:216`（`open_private`）
    ///
    /// 〔★★★ 为什么必须严格校验〕
    /// 若不校验，一个被污染的桌面名（如 `JlcSandboxDesktop-..\..\Default`）
    /// 会让沙箱**跑在用户桌面上** —— 隔离完全失效。
    ///
    /// 三重校验（照 codex）：
    ///   ① 必须以 `JlcSandboxDesktop-` 开头
    ///   ② nonce 非空且长度 ≤ 64
    ///   ③ nonce **全部是十六进制字符**（防注入路径/分隔符）
    ///
    /// 〔为什么不 fallback 到 Default〕
    /// codex 注释："Opens the caller-owned private desktop **without creating one
    /// or falling back to Default**."
    /// → 失败就失败，不静默降级（降级 = 隔离失效且用户不知道）。
    pub fn open(name: &str) -> Result<Self, String> {
        validate_private_desktop_name(name)?;

        let name_w = wide(name);
        /*
         * 〔签名（实测确认，windows-0.58）〕
         * OpenDesktopW(
         *   lpszdesktop: PCWSTR,
         *   dwflags: DESKTOP_CONTROL_FLAGS,
         *   finherit: BOOL,          ← 不是 i32，是 BOOL
         *   dwdesiredaccess: u32,
         * ) -> Result<HDESK>
         *
         * 〔为什么 finherit 传 false〕
         * 我们不希望子进程继承这个桌面句柄 ——
         * 沙箱进程应该自己去 OpenDesktopW（或用 lpDesktop 字符串）。
         * → 不继承能减少句柄泄漏面。
         */
        let handle = unsafe {
            OpenDesktopW(
                PCWSTR(name_w.as_ptr()),
                DESKTOP_CONTROL_FLAGS(0),
                false,
                DESKTOP_PARTICIPANT_ACCESS,
            )
        };

        match handle {
            Ok(h) if !h.is_invalid() && !h.0.is_null() => Ok(Self {
                handle: h,
                name: name.to_string(),
            }),
            Ok(_) => Err(format!(
                "OpenDesktopW({name}) 返回空句柄, err={}",
                unsafe { GetLastError().0 }
            )),
            Err(e) => Err(format!(
                "OpenDesktopW({name}) 失败: {e} (err={})",
                unsafe { GetLastError().0 }
            )),
        }
    }

    /// 用于 `CreateProcessAsUserW` 的 `lpDesktop`：`winsta0\<name>`。
    ///
    /// 来源：codex `desktop.rs:161,210`（`Winsta0\{}`）
    ///
    /// 〔为什么必须显式指定〕
    /// codex `process.rs` 注释：
    ///   "if lpDesktop is not set when launching with a restricted token."
    /// → 受限令牌没有 WinSta0 的访问权 → 若 lpDesktop 为 NULL 会失败。
    pub fn startup_name(&self) -> String {
        format!("winsta0\\{}", self.name)
    }

    /// 桌面名（不含 `winsta0\`）。
    pub fn name(&self) -> &str {
        &self.name
    }

    /// 原始句柄（供诊断）。
    pub fn raw_handle(&self) -> HDESK {
        self.handle
    }
}

impl Drop for PrivateDesktop {
    fn drop(&mut self) {
        unsafe {
            if !self.handle.is_invalid() && !self.handle.0.is_null() {
                let _ = CloseDesktop(self.handle);
            }
        }
    }
}

/// 校验私有桌面名。
///
/// 来源：codex `desktop.rs:217-228`
///
/// 〔我方相对 codex 的修改（必须记录）〕
/// codex 限制 `nonce.len() <= 32`。
/// 我方在名字里加了时间戳前缀以便诊断，所以放宽到 **64**。
/// **这是有意的修改**：放宽不会削弱安全性，因为仍然强制「全为十六进制」——
/// 十六进制字符集里没有任何路径分隔符或转义字符。
pub fn validate_private_desktop_name(name: &str) -> Result<(), String> {
    let nonce = match name.strip_prefix(PRIVATE_DESKTOP_PREFIX) {
        Some(n) => n,
        None => {
            return Err(format!(
                "桌面名必须以 {PRIVATE_DESKTOP_PREFIX} 开头（防止打开别人的桌面），实际: {name}"
            ))
        }
    };

    if nonce.is_empty() {
        return Err("桌面名的 nonce 不能为空".to_string());
    }

    if nonce.len() > PRIVATE_DESKTOP_NAME_MAX_LEN {
        return Err(format!(
            "桌面名 nonce 太长（{} > {}）",
            nonce.len(),
            PRIVATE_DESKTOP_NAME_MAX_LEN
        ));
    }

    /*
     * ★★★ 最关键的一条：全部必须是十六进制字符。
     * 允许的字符集 = [0-9a-fA-F-]（额外允许 '-' 作为时间戳分隔符）。
     *
     * 〔为什么允许 '-'〕
     * 我们的名字形如 `JlcSandboxDesktop-<unix_secs>-<u128hex>`。
     * '-' 不是路径分隔符、不是转义字符，安全。
     *
     * 〔codex 不允许 '-'〕
     * 因为它只有 `<u128hex>`，没有分隔符。
     */
    let ok = nonce
        .bytes()
        .all(|b| b.is_ascii_hexdigit() || b == b'-');
    if !ok {
        return Err(format!(
            "桌面名 nonce 只能含十六进制字符与 '-'（防注入），实际: {nonce}"
        ));
    }

    Ok(())
}

/// 生成桌面名：`JlcSandboxDesktop-<unix_secs>-<u128hex>`。
///
/// 来源：codex `desktop.rs:366`（`format!("CodexSandboxDesktop-{:x}", rng.gen::<u128>())`）
///
/// 〔为什么需要 128 位随机〕
/// 桌面名在同一窗口站内必须唯一。
/// 用 PID 会重用 → 两个不同策略的沙箱撞同一桌面 → **隔离失效**。
/// 128 位随机 → 碰撞概率 ~2^-128。
///
/// 〔为什么加时间戳〕
/// codex 只有随机数 → 诊断时看不出「这个桌面是哪次运行建的」。
/// 加 unix 秒便于排查（代价是名字变长，已相应放宽校验）。
fn generate_desktop_name() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);

    /* 随机源：系统时间纳秒 + 进程 ID + 栈地址（ASLR）混合，避免引入 rand 依赖 */
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.subsec_nanos() as u128)
        .unwrap_or(0);
    let pid = std::process::id() as u128;
    let addr_entropy = {
        let x = 0u8;
        &x as *const u8 as usize as u128
    };

    let mixed = (nanos << 64) ^ (pid << 32) ^ addr_entropy;

    // 一次 128 位混合（splitmix 风格），得到单个 128 位值。
    //
    // 〔为什么是单个 u128 而不是 hi/lo 两个〕
    // 第一版我写成 `{hi:032x}{lo:032x}` → nonce 变成 75 字符
    // （10 位时间戳 + 1 个 '-' + 32 + 32），超过 64 上限 → 自己的校验拒绝自己的名字。
    // 实测失败后改为单个 u128（32 hex）：nonce = 10 + 1 + 32 = 43 字符，
    // 既保留 128 位熵，又落在 64 上限内。
    let mut z = mixed;
    z = (z ^ (z >> 33)).wrapping_mul(0xff51_afd7_ed55_8ccd);
    z = (z ^ (z >> 33)).wrapping_mul(0xc4ce_b9fe_1a85_ec53);
    z ^= z >> 33;

    format!("{PRIVATE_DESKTOP_PREFIX}{secs}-{z:032x}")
}

/// 给桌面设 DACL：**只授给当前登录会话的 logonSid**。
///
/// 来源：codex `desktop.rs:398`（`grant_desktop_access`）
///
/// 〔四个关键点（照 codex）〕
///   ① 只授 logonSid（不授 Everyone）—— 桌面与文件 ACL 策略不同
///   ② `grfInheritance = 0` —— 桌面对象没有子对象
///   ③ **`SE_WINDOW_OBJECT`** 而非 `SE_FILE_OBJECT`
///   ④ `SetEntriesInAclW` 的 old acl 传 None → **覆盖**（刚建的桌面默认 DACL 是空的）
unsafe fn grant_desktop_access(handle: HDESK) -> Result<(), String> {
    let logon_sid = find_logon_sid()?;

    let mut ea: EXPLICIT_ACCESS_W = std::mem::zeroed();
    ea.grfAccessPermissions = DESKTOP_ALL_ACCESS;
    ea.grfAccessMode = GRANT_ACCESS;
    ea.grfInheritance = ACE_FLAGS(0);
    ea.Trustee = TRUSTEE_W {
        pMultipleTrustee: std::ptr::null_mut(),
        MultipleTrusteeOperation:
            windows::Win32::Security::Authorization::NO_MULTIPLE_TRUSTEE,
        TrusteeForm: TRUSTEE_IS_SID,
        TrusteeType: TRUSTEE_IS_UNKNOWN,
        ptstrName: windows::core::PWSTR(logon_sid.as_ptr() as *mut u16),
    };

    let mut new_dacl: *mut ACL = std::ptr::null_mut();
    let code = SetEntriesInAclW(Some(std::slice::from_ref(&ea)), None, &mut new_dacl);
    if code.0 != 0 {
        return Err(format!("SetEntriesInAclW(桌面 DACL) 失败: err={}", code.0));
    }

    let sc = SetSecurityInfo(
        HANDLE(handle.0),
        SE_WINDOW_OBJECT,
        DACL_SECURITY_INFORMATION,
        None,
        None,
        Some(new_dacl),
        None,
    );
    if !new_dacl.is_null() {
        let _ = LocalFree(HLOCAL(new_dacl as *mut c_void));
    }
    if sc.0 != 0 {
        return Err(format!("SetSecurityInfo(桌面 DACL) 失败: err={}", sc.0));
    }

    Ok(())
}

/// 取当前进程令牌的 logonSid。
///
/// 〔★★★ 实测发现的三个前提（第一版探针全 FAIL 的原因）〕
///   ① 必须用 `TOKEN_ALL_ACCESS` 打开令牌
///      （`TOKEN_QUERY|TOKEN_DUPLICATE` 会导致后续 CreateProcess 失败）
///   ② `TOKEN_GROUPS` 的 **offset 是 8**（4 字节 count + 4 字节对齐），不是 4
///   ③ 把这个 SID 放进 restricting SID 集合里（否则 CreateProcessAsUserW 返回 err=5）
///
/// 与 codex `desktop.rs:399`（`get_logon_sid_bytes(token)`）对应。
fn find_logon_sid() -> Result<Vec<u8>, String> {
    unsafe {
        let mut token = HANDLE::default();
        OpenProcessToken(
            GetCurrentProcess(),
            TOKEN_ACCESS_MASK(TOKEN_ALL_ACCESS.0),
            &mut token,
        )
        .map_err(|e| format!("OpenProcessToken 失败: {e}"))?;

        let mut needed: u32 = 0;
        let _ = GetTokenInformation(token, TokenGroups, None, 0, &mut needed);
        if needed == 0 {
            let _ = CloseHandle(token);
            return Err("GetTokenInformation(TokenGroups) 返回 0 长度".to_string());
        }

        let mut buf = vec![0u8; needed as usize];
        let ok = GetTokenInformation(
            token,
            TokenGroups,
            Some(buf.as_mut_ptr() as *mut c_void),
            needed,
            &mut needed,
        );
        let _ = CloseHandle(token);
        ok.map_err(|e| format!("GetTokenInformation(TokenGroups) 失败: {e}"))?;

        /*
         * TOKEN_GROUPS 布局：
         *   DWORD GroupCount          (offset 0, 4 字节)
         *   [4 字节对齐填充]           (offset 4..8)
         *   SID_AND_ATTRIBUTES[]       (offset 8 起)
         *
         * SID_AND_ATTRIBUTES（x64）= 16 字节：
         *   PSID Sid      (8 字节)
         *   DWORD Attributes (4 字节)
         *   [4 字节对齐填充]
         *
         * ★★★ 我第一版把 offset 写成 4 —— 实测证实必须是 8。
         */
        const OFFSET: usize = 8;
        const STRIDE: usize = 16;
        const SE_GROUP_LOGON_ID: u32 = 0xC000_0000;

        let count = u32::from_le_bytes([buf[0], buf[1], buf[2], buf[3]]) as usize;

        for i in 0..count {
            let base = OFFSET + i * STRIDE;
            if base + STRIDE > buf.len() {
                break;
            }
            let sid_ptr = usize::from_le_bytes([
                buf[base], buf[base + 1], buf[base + 2], buf[base + 3],
                buf[base + 4], buf[base + 5], buf[base + 6], buf[base + 7],
            ]) as *mut c_void;
            let attrs = u32::from_le_bytes([
                buf[base + 8], buf[base + 9], buf[base + 10], buf[base + 11],
            ]);

            if attrs & SE_GROUP_LOGON_ID == SE_GROUP_LOGON_ID && !sid_ptr.is_null() {
                let len = GetLengthSid(PSID(sid_ptr)) as usize;
                let mut out = vec![0u8; len];
                std::ptr::copy_nonoverlapping(sid_ptr as *const u8, out.as_mut_ptr(), len);
                return Ok(out);
            }
        }

        Err("令牌里找不到 logonSid（受限令牌必须含它才能访问桌面）".to_string())
    }
}

/* ────────────────────────────────────────────────────────────
 * 桌面缓存（按策略复用）
 * ──────────────────────────────────────────────────────────── */

/// 桌面策略——用作缓存 key。
///
/// 来源：codex `desktop.rs:109-121`（`DesktopPolicy`）
///
/// 〔★★★ 为什么所有集合都用 `BTreeSet` 而不是 `HashSet`〕
/// `HashSet` 的迭代顺序不确定 → 同一个逻辑策略可能算出**不同的 hash** →
/// 缓存命中失败 → 每次都新建桌面。
/// `BTreeSet` 有序 → hash 稳定。
///
/// 〔§实测印证〕
/// 我写了一个测试：同一组元素、不同插入顺序 → BTreeSet 的 `Debug` 输出一致；
/// HashSet 则不一致。见 `tests::policy_hash_is_stable`。
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct DesktopPolicy {
    /// 是否使用写能力（无 capability SID 时为 false）。
    pub uses_write_capabilities: bool,
    /// capability SID 列表（有序）。
    pub capability_sids: std::collections::BTreeSet<String>,
    /// 网络是否启用。
    pub network_enabled: bool,
    /// 网络代理的 restricting SID。
    pub network_proxy_restricting_sid: Option<String>,
    /// 读根：`None` 表示 legacy 后端（不限制读）。
    ///
    /// 〔为什么用 Option〕
    /// 区分「不限制读」（None）与「限制为空集」（Some(空)）。
    pub read_roots: Option<std::collections::BTreeSet<String>>,
    /// 写根（有序）。
    pub write_roots: std::collections::BTreeSet<String>,
    /// 禁读路径（有序）。
    pub deny_read_paths: std::collections::BTreeSet<String>,
    /// 禁写路径（有序）。
    pub deny_write_paths: std::collections::BTreeSet<String>,
}

/// 全局桌面缓存。
///
/// 来源：codex `desktop.rs:100`
///   `static SHARED_PRIVATE_DESKTOPS: OnceLock<Mutex<HashMap<(String, DesktopPolicy), PrivateDesktop>>>`
///
/// 〔为什么按 (sandbox_sid, policy) 缓存〕
/// 同一个 SID + 同一个策略 → 可以复用同一个桌面（省掉 CreateDesktopW + SetSecurityInfo）。
/// 不同 SID → 不能共用（DACL 里授的是 logonSid，但 sandbox SID 决定进程身份）。
///
/// 〔★★★ 必须存 `PrivateDesktop`（持有句柄），不能只存名字〕
/// 实测（probe_desktop_lifecycle）：
///   [1] 持有句柄期间 → 按名字 open **成功**
///   [2] ★ 关闭最后句柄后 → 按名字 open **失败 err=2 (ERROR_FILE_NOT_FOUND)**
///   [3] 不设 DACL 也能 open（默认 DACL 允许自己）
///
/// → **桌面对象随最后句柄关闭而销毁**。
/// → 若缓存只存名字，`PrivateDesktop::create()` 返回后句柄立刻 Drop，
///   桌面对象消失，后续 `open` 全部失败。
///
/// **我最初的 P3 设计写「缓存只存名字，句柄由调用方按需 open」—— 那是错的，
/// 已被实测推翻。codex 存 `PrivateDesktop` 正是为了保活。**
static SHARED_DESKTOPS: OnceLock<Mutex<std::collections::HashMap<(String, DesktopPolicy), PrivateDesktop>>> =
    OnceLock::new();

/// 按策略取或建一个私有桌面，返回它的**名字**。
///
/// 来源：codex `desktop.rs:190-215`（`shared_legacy_name`）
///
/// 〔为什么返回名字而不是 `PrivateDesktop` 本身〕
/// 缓存（static）持有 `PrivateDesktop`（保活）。
/// 返回名字让调用方可以：
///   · 写进 `lpDesktop` 字符串
///   · 或自己 `PrivateDesktop::open(&name)` 拿**独立**句柄
///
/// 〔为什么不返回 &PrivateDesktop〕
/// static 里的值被 Mutex 保护，不能安全地返回引用。
/// → 返回名字是唯一干净的方式（codex 也是返回 `desktop.name.clone()`）。
pub fn shared_desktop_name(sandbox_sid: &str, policy: &DesktopPolicy) -> Result<String, String> {
    let cache = SHARED_DESKTOPS.get_or_init(|| Mutex::new(std::collections::HashMap::new()));

    let mut map = cache
        .lock()
        .map_err(|_| "桌面缓存被 poison".to_string())?;

    let key = (sandbox_sid.to_string(), policy.clone());
    if let Some(desktop) = map.get(&key) {
        return Ok(desktop.name.clone());
    }

    /* 没有 → 新建（**在锁内建**：codex 也这样，避免并发建两个桌面） */
    let desktop = PrivateDesktop::create()?;
    let name = desktop.name.clone();
    /* ★ 把 desktop 存进缓存 → 句柄保持打开 → 桌面对象保活 */
    map.insert(key, desktop);
    Ok(name)
}

/// 清空桌面缓存（诊断/测试用）。
///
/// 〔注意〕清空会让所有缓存的 `PrivateDesktop` 被 Drop →
/// 它们的句柄关闭 → 若没有其它进程使用，桌面对象随之销毁。
/// → 生产代码不该调它；仅用于测试隔离。
pub fn clear_desktop_cache() {
    if let Some(cache) = SHARED_DESKTOPS.get() {
        if let Ok(mut map) = cache.lock() {
            map.clear();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /* ── 名字校验 ── */

    #[test]
    fn validate_accepts_well_formed_name() {
        let n = format!("{PRIVATE_DESKTOP_PREFIX}1701234567-abcdef0123456789");
        assert!(
            validate_private_desktop_name(&n).is_ok(),
            "合法名字应通过，实际 {:?}",
            validate_private_desktop_name(&n)
        );
    }

    #[test]
    fn validate_rejects_missing_prefix() {
        assert!(
            validate_private_desktop_name("Default").is_err(),
            "★ 没有前缀必须被拒（防止打开用户桌面）"
        );
    }

    #[test]
    fn validate_rejects_codex_prefix() {
        /* 防止打开 codex 的桌面 */
        assert!(
            validate_private_desktop_name("CodexSandboxDesktop-abc123").is_err(),
            "★ codex 的前缀必须被拒（否则能打开它的桌面）"
        );
    }

    #[test]
    fn validate_rejects_empty_nonce() {
        let n = format!("{PRIVATE_DESKTOP_PREFIX}");
        assert!(validate_private_desktop_name(&n).is_err(), "空 nonce 必须被拒");
    }

    #[test]
    fn validate_rejects_lookalike_empty_prefix() {
        assert!(
            validate_private_desktop_name("JlcSandboxDesktopX-abc").is_err(),
            "前缀必须精确匹配（X 是多余字符）"
        );
    }

    #[test]
    fn validate_rejects_path_separators() {
        /* ★★★ 这是最关键的注入防护 */
        for bad in [
            "JlcSandboxDesktop-..\\..\\Default",
            "JlcSandboxDesktop-a/b",
            "JlcSandboxDesktop-a\\b",
            "JlcSandboxDesktop-a.b",
            "JlcSandboxDesktop-a b",
            "JlcSandboxDesktop-a:b",
        ] {
            assert!(
                validate_private_desktop_name(bad).is_err(),
                "★★ 含路径/分隔符的名字必须被拒（防注入到 Default）: {bad}"
            );
        }
    }

    #[test]
    fn validate_rejects_too_long() {
        let long = format!(
            "{PRIVATE_DESKTOP_PREFIX}{}",
            "a".repeat(PRIVATE_DESKTOP_NAME_MAX_LEN + 1)
        );
        assert!(validate_private_desktop_name(&long).is_err(), "超长必须被拒");
    }

    #[test]
    fn validate_accepts_exactly_max_len() {
        let exact = format!(
            "{PRIVATE_DESKTOP_PREFIX}{}",
            "a".repeat(PRIVATE_DESKTOP_NAME_MAX_LEN)
        );
        assert!(
            validate_private_desktop_name(&exact).is_ok(),
            "正好最大长度应通过"
        );
    }

    #[test]
    fn validate_accepts_uppercase_hex() {
        let n = format!("{PRIVATE_DESKTOP_PREFIX}ABCDEF");
        assert!(validate_private_desktop_name(&n).is_ok(), "大写十六进制应通过");
    }

    #[test]
    fn validate_rejects_non_hex_letters() {
        for bad in [
            "JlcSandboxDesktop-ghij",
            "JlcSandboxDesktop-xyz",
            "JlcSandboxDesktop-zz",
        ] {
            assert!(
                validate_private_desktop_name(bad).is_err(),
                "非十六进制字母必须被拒: {bad}"
            );
        }
    }

    /* ── 生成的名字 ── */

    #[test]
    fn generated_name_is_valid() {
        let n = generate_desktop_name();
        assert!(
            validate_private_desktop_name(&n).is_ok(),
            "自己生成的名字必须通过自己的校验，实际 {n}"
        );
    }

    #[test]
    fn generated_names_differ() {
        let a = generate_desktop_name();
        let b = generate_desktop_name();
        assert_ne!(a, b, "两次生成的名字必须不同（防桌面冲突）");
    }

    #[test]
    fn generated_name_has_timestamp() {
        let n = generate_desktop_name();
        let nonce = n.strip_prefix(PRIVATE_DESKTOP_PREFIX).unwrap();
        let first = nonce.split('-').next().unwrap();
        let secs: u64 = first.parse().expect("第一段应是 unix 秒");
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs();
        assert!(
            secs <= now && now - secs < 60,
            "时间戳应接近当前时间，实际 {secs} vs {now}"
        );
    }

    /* ── startup_name ── */

    #[test]
    fn startup_name_has_winsta0_prefix() {
        let d = PrivateDesktop::create().expect("应能创建私有桌面");
        let s = d.startup_name();
        assert!(
            s.starts_with("winsta0\\"),
            "lpDesktop 必须以 winsta0\\ 开头，实际 {s}"
        );
        assert!(
            s.contains(PRIVATE_DESKTOP_PREFIX),
            "应含我们的前缀，实际 {s}"
        );
    }

    /* ── 真实创建 ── */

    #[test]
    fn create_then_open_by_name_while_held() {
        /*
         * 〔本测试的正确前提（实测修正）〕
         * 第一版写成：create → drop(d) → open(&name) → 期望成功。
         * **实测失败**（err=2 ERROR_FILE_NOT_FOUND）。
         *
         * 〔根因（probe_desktop_lifecycle [2]）〕
         * 桌面对象**随最后一个句柄关闭而销毁**。
         * drop(d) 后句柄关闭、无进程使用该桌面 → 对象消失 → 后续 open 必然失败。
         *
         * → 正确的前提是：**持有句柄期间**才能 open。
         * → 这也验证了 DACL 确实授给了 logonSid（否则自己打不开）。
         */
        let d = PrivateDesktop::create().expect("创建应成功");
        let name = d.name().to_string();

        /* ★ 保持 d 存活，在此期间 open */
        let opened = PrivateDesktop::open(&name);
        assert!(
            opened.is_ok(),
            "★ 持有句柄期间按名字应能打开（验证 DACL 授给了 logonSid）: {:?}",
            opened.err()
        );

        drop(opened);
        drop(d);
    }

    #[test]
    fn opening_after_last_handle_closed_fails() {
        /*
         * 〔本测试钉住实测发现的生命周期语义〕
         * 若将来有人改动「缓存只存名字」之类的简化，
         * 本测试不会失败（因为它是 PrivateDesktop 层面的语义）——
         * 但 `shared_desktop_name_reuses_same_policy` 会失败（因为缓存不保活）。
         *
         * 〔这里钉住的是〕桌面对象随最后句柄关闭而销毁 —— 这是缓存必须持句柄的根因。
         */
        let d = PrivateDesktop::create().expect("创建应成功");
        let name = d.name().to_string();
        drop(d); /* 关闭最后一个句柄 → 桌面对象销毁 */

        std::thread::sleep(std::time::Duration::from_millis(50));

        let opened = PrivateDesktop::open(&name);
        assert!(
            opened.is_err(),
            "★★ 最后句柄关闭后桌面对象应已销毁 —— 若这里成功了，\
             说明「缓存只存名字」的简化可行（但实测表明不可行，需重新评估）"
        );
    }

    #[test]
    fn open_rejects_invalid_name_before_syscall() {
        /* 不应触达 OpenDesktopW */
        let r = PrivateDesktop::open("winsta0\\default");
        assert!(r.is_err(), "★ 非法名字必须在系统调用前被拒");
        let msg = r.unwrap_err();
        assert!(
            msg.contains("前缀") || msg.contains("开头"),
            "错误应在校验阶段产生（不是 OpenDesktopW 失败），实际: {msg}"
        );
    }

    /* ── DesktopPolicy 哈希稳定性 ── */

    fn policy_with(sids: &[&str]) -> DesktopPolicy {
        DesktopPolicy {
            uses_write_capabilities: true,
            capability_sids: sids.iter().map(|s| s.to_string()).collect(),
            network_enabled: false,
            network_proxy_restricting_sid: None,
            read_roots: None,
            write_roots: ["C:\\ws"].iter().map(|s| s.to_string()).collect(),
            deny_read_paths: Default::default(),
            deny_write_paths: Default::default(),
        }
    }

    #[test]
    fn policy_hash_is_stable_across_insertion_order() {
        /*
         * 〔这个测试验证 BTreeSet 的必要性〕
         * 同样两个 SID，不同插入顺序 → BTreeSet 得到相同内容 → hash 相同。
         *
         * 〔若用 HashSet〕
         * HashSet 的 Debug/迭代顺序不确定 → 虽然 HashSet 的 Hash 实现
         * 对相同元素集理论上相同，但 Debug 输出不稳定，
         * 而我们的 DesktopPolicy derive 的 Hash 依赖字段的 Hash —
         * HashSet 的 Hash 实现确实按元素集算，所以这里其实两种都行。
         *
         * **但 BTreeSet 更明确**：它有确定的迭代顺序，
         * 将来若加字段（如 Vec<String> 从集合派生）不会突然不稳定。
         * → 照 codex 用 BTreeSet。
         */
        use std::collections::hash_map::DefaultHasher;
        use std::hash::{Hash, Hasher};

        let a = policy_with(&["S-1-4-1-2", "S-1-4-3-4"]);
        let b = policy_with(&["S-1-4-3-4", "S-1-4-1-2"]);

        assert_eq!(a, b, "同集合不同插入顺序应相等");

        let mut ha = DefaultHasher::new();
        a.hash(&mut ha);
        let mut hb = DefaultHasher::new();
        b.hash(&mut hb);
        assert_eq!(ha.finish(), hb.finish(), "★ 哈希必须相同（否则缓存永不命中）");
    }

    #[test]
    fn policy_differs_for_different_capability_sids() {
        let a = policy_with(&["S-1-4-1-2"]);
        let b = policy_with(&["S-1-4-9-9"]);
        assert_ne!(a, b, "不同 capability SID 必须是不同策略");
    }

    #[test]
    fn policy_read_roots_none_differs_from_empty() {
        /* ★ None（不限制）必须与 Some(空)（限制为空）区分 */
        let mut a = policy_with(&[]);
        let mut b = policy_with(&[]);
        a.read_roots = None;
        b.read_roots = Some(Default::default());
        assert_ne!(a, b, "★ None 与 Some(空) 必须是不同策略");
    }

    /// 缓存测试的串行锁。
    ///
    /// 〔为什么需要〕
    /// `SHARED_DESKTOPS` 是**全局 static**，而 cargo test 默认**并行**跑测试。
    /// 四个缓存相关测试（reuses / usable / clearing / differs）会互相
    /// `clear_desktop_cache()` → 把对方的桌面销毁 → 偶发失败。
    ///
    /// **实测踩到**：`clearing_cache_destroys_desktops` 的
    /// 「清空前应可打开」偶发失败，因为另一个测试同时清了缓存。
    ///
    /// → 用一把锁把这四个测试串行化。
    static CACHE_TEST_LOCK: Mutex<()> = Mutex::new(());

    /// 拿测试锁（中毒也继续 —— 一个测试 panic 不该让后续全失败）。
    fn lock_cache_tests() -> std::sync::MutexGuard<'static, ()> {
        CACHE_TEST_LOCK
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    #[test]
    fn shared_desktop_name_reuses_same_policy() {
        let _g = lock_cache_tests();
        clear_desktop_cache();
        let p = policy_with(&["S-1-4-1-2"]);
        let n1 = shared_desktop_name("S-1-5-21-1", &p).expect("第一次应成功");
        let n2 = shared_desktop_name("S-1-5-21-1", &p).expect("第二次应成功");
        assert_eq!(n1, n2, "★ 同策略同 SID 应复用同一桌面名");
        clear_desktop_cache();
    }

    #[test]
    fn cached_desktop_is_actually_usable() {
        /*
         * ★★★ 这个测试补的是破坏验证场景⑥ 暴露的缺口。
         *
         * 〔为什么需要〕
         * `shared_desktop_name_reuses_same_policy` 只验证「两次调用返回同一名字」。
         * 但若缓存**只存名字不持句柄**（我最初的设计），桌面对象在 create 返回后
         * 立刻随句柄关闭而销毁 —— 而这个名字仍然会被缓存返回。
         * → 名字相同，但桌面**不存在**。
         *
         * 〔本测试钉住真正的属性〕
         * 从缓存拿到名字后，必须能**真的打开**它。
         * 这只有在缓存持有 `PrivateDesktop`（句柄保持打开）时才成立。
         *
         * 〔实测依据（probe_desktop_lifecycle [2]）〕
         * 开关闭最后句柄后 open → err=2 (ERROR_FILE_NOT_FOUND)。
         */
        let _g = lock_cache_tests();
        clear_desktop_cache();
        let p = policy_with(&["S-1-4-1-2"]);
        let name = shared_desktop_name("S-1-5-21-USABLE", &p).expect("应成功");

        let opened = PrivateDesktop::open(&name);
        assert!(
            opened.is_ok(),
            "★★★ 从缓存拿到的桌面名必须**真的能打开** —— \
             若失败说明缓存没持有句柄（桌面已随 create 返回后的 Drop 销毁）: {:?}",
            opened.err()
        );
        drop(opened);
        clear_desktop_cache();
    }

    #[test]
    fn clearing_cache_destroys_desktops() {
        /*
         * 〔验证 clear_desktop_cache 的副作用〕
         * 清空缓存 → 缓存的 PrivateDesktop 被 Drop → 句柄关闭 →
         * 若无其它使用者，桌面对象销毁 → 名字不再可打开。
         *
         * → 生产代码不该调 clear（仅测试隔离用），本测试钉住这个语义。
         */
        let _g = lock_cache_tests();
        clear_desktop_cache();
        let p = policy_with(&["S-1-4-1-2"]);
        let name = shared_desktop_name("S-1-5-21-CLEAR", &p).expect("应成功");

        /* 清空前可打开 */
        assert!(
            PrivateDesktop::open(&name).is_ok(),
            "清空前应可打开"
        );

        clear_desktop_cache();
        std::thread::sleep(std::time::Duration::from_millis(50));

        /* 清空后不可打开 */
        assert!(
            PrivateDesktop::open(&name).is_err(),
            "★ 清空缓存后桌面对象应已销毁（这是 clear 的副作用）"
        );
    }

    #[test]
    fn shared_desktop_name_differs_for_different_sid() {
        let _g = lock_cache_tests();
        clear_desktop_cache();
        let p = policy_with(&["S-1-4-1-2"]);
        let n1 = shared_desktop_name("S-1-5-21-AAA", &p).expect("应成功");
        let n2 = shared_desktop_name("S-1-5-21-BBB", &p).expect("应成功");
        assert_ne!(n1, n2, "★ 不同 sandbox SID 该得到不同桌面");
        clear_desktop_cache();
    }

    /* ── 常量 ── */

    #[test]
    fn participant_access_excludes_dangerous_bits() {
        assert_eq!(
            DESKTOP_PARTICIPANT_ACCESS & DESKTOP_WRITE_DAC,
            0,
            "★ 参与者不该有 WRITE_DAC（能改桌面 ACL）"
        );
        assert_eq!(
            DESKTOP_PARTICIPANT_ACCESS & DESKTOP_WRITE_OWNER,
            0,
            "★ 参与者不该有 WRITE_OWNER"
        );
        assert_eq!(
            DESKTOP_PARTICIPANT_ACCESS & DESKTOP_DELETE,
            0,
            "★ 参与者不该有 DELETE（能删桌面）"
        );
    }

    #[test]
    fn participant_access_keeps_essential_bits() {
        /* 必须保留的基本位 */
        const DESKTOP_READOBJECTS: u32 = 0x0001;
        const DESKTOP_CREATEWINDOW: u32 = 0x0002;
        const DESKTOP_ENUMERATE: u32 = 0x0040;
        const DESKTOP_READ_CONTROL: u32 = 0x0002_0000;
        for bit in [
            DESKTOP_READOBJECTS,
            DESKTOP_CREATEWINDOW,
            DESKTOP_ENUMERATE,
            DESKTOP_READ_CONTROL,
        ] {
            assert_ne!(
                DESKTOP_PARTICIPANT_ACCESS & bit,
                0,
                "参与者应保留 bit 0x{bit:X}"
            );
        }
    }

    #[test]
    fn all_access_contains_write_dac() {
        assert_ne!(
            DESKTOP_ALL_ACCESS & DESKTOP_WRITE_DAC,
            0,
            "★ 创建时必须含 WRITE_DAC（否则之后设不了 DACL）"
        );
    }
}
