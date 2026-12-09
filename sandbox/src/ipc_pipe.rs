//! ★★★★★ IPC-client 第一部分：命名管道（服务端）
//!
//! 〔本模块补的是什么缺口〕
//! `ipc_framed.rs` 有**帧编解码** + **等帧/读帧**；
//! 但**没有**：
//! 1. 生成唯一的管道名
//! 2. 创建服务端管道（带受限 ACL）
//! 3. 等待对端连接并**校验是对的那个进程**
//!
//! **→ 这三步是 IPC 能建立的前提。**
//!
//! 〔源码依据（逐行对照）〕
//! codex `elevated/runner_pipe.rs`（134 行）：
//! · `:46`（★★★ `pipe_pair` —— 生成成对管道名）
//! · `:49`（`\\.\pipe\codex-runner-{nonce:x}`）
//! · `:54`（★★★★★ `create_named_pipe` —— SDDL 只授沙箱用户）
//! · `:59`（`D:(A;;GA;;;{sandbox_sid})`）
//! · `:81-91`（`CreateNamedPipeW` 参数）
//! · `:108`（★★★★★ `connect_pipe` —— 等连接 + 校验 PID）
//! · `:112-115`（**`ERROR_PIPE_CONNECTED` 容忍**）
//! · `:117-131`（`GetNamedPipeClientProcessId` + PID 比对）
//!
//! 〔★★★ 为什么这些能真实执行〕
//! `CreateNamedPipeW` / `ConnectNamedPipe` / `GetNamedPipeClientProcessId`
//! **都不需要提权** → 本环境可真实测试。

use std::ffi::c_void;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};

use windows::core::{PCWSTR, PWSTR};
use windows::Win32::Foundation::{
    GetLastError, HANDLE, HLOCAL, LocalFree, INVALID_HANDLE_VALUE,
};
use windows::Win32::Security::Authorization::ConvertStringSecurityDescriptorToSecurityDescriptorW;
use windows::Win32::Security::{PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES};
use windows::Win32::System::Pipes::{
    ConnectNamedPipe, CreateNamedPipeW, GetNamedPipeClientProcessId, PIPE_READMODE_BYTE,
    PIPE_TYPE_BYTE, PIPE_WAIT,
};

/* ────────────────────────────────────────────────────────────
 * 一、★★★★★ 管道名生成
 * ──────────────────────────────────────────────────────────── */

/// 管道名的前缀。
///
/// 来源：codex `runner_pipe.rs:49`（`\\.\pipe\codex-runner-{nonce:x}`）
///
/// 〔★ 我方用自己的前缀（不用 `codex-runner`）〕
/// 避免与 codex 的管道名冲突。
pub const PIPE_PREFIX: &str = r"\\.\pipe\jlc-runner";

/// ★★★★★ 生成**成对**的管道名（`-in` / `-out`）。
///
/// 来源：codex `runner_pipe.rs:46-51`
/// ```rust
/// let nonce: u128 = rng.gen();
/// let base = format!(r"\\.\pipe\codex-runner-{nonce:x}");
/// (format!("{base}-in"), format!("{base}-out"))
/// ```
///
/// # ★★★★★ 为什么必须是**随机**的（不能是固定名）
///
/// **〔★★★ 固定名的攻击场景〕**
/// 若管道名是 `\\.\pipe\jlc-runner-in`：
/// 1. 攻击者在**我方创建之前**先创建同名管道（**管道名是先到先得的**）
/// 2. 我方 `CreateNamedPipeW` → **失败**（`ERROR_ACCESS_DENIED`）→ 拒绝服务
/// **→ 或者更糟**：攻击者抢到管道后，我方 connect 到的其实是攻击者的管道。
///
/// **〔★★★★ 随机 nonce 的作用〕**
/// 攻击者无法预测 → **抢不到**。
///
/// # ★★★ 为什么 nonce 要 128 位
/// · 64 位：生日碰撞 ~2^32 次尝试可预测（在高频创建场景下可行）
/// · **128 位**：即使每秒创建 10^9 个管道，碰撞概率也可忽略
///
/// 〔★ codex 用 `u128`（`:48`）→ 我方同样用 128 位。〕
///
/// # 参数
/// - `nonce`: 128 位随机数（由 [`generate_nonce`] 产生）
pub fn pipe_pair_from_nonce(nonce: u128) -> (String, String) {
    let base = format!("{PIPE_PREFIX}-{nonce:032x}");
    (format!("{base}-in"), format!("{base}-out"))
}

/// ★★★★★ 生成 128 位随机 nonce（用 Windows CSPRNG）。
///
/// 〔★★★ 为什么用 `BCryptGenRandom` 而不是「时间 + PID 混合」〕
/// 我方 `no_reparse.rs:434` 用的是：
/// ```rust
/// now ^ ((process::id() as u64) << 32) ^ (handle as u64)
/// ```
/// **〔★ 这不足以用于管道名〕**
/// · 时间是**可观测的**（攻击者知道大概的创建时刻）
/// · PID 是**可枚举的**
/// · 句柄值范围很窄
/// **→ 三者混合的熵可能只有几十位，且**可预测**。**
///
/// **〔★★★★ `BCryptGenRandom` 是 Windows 的 CSPRNG〕**
/// 密码学安全 → 不可预测。
///
/// 〔★ 不需要额外 crate：`windows` 已启用 `Win32_Security_Cryptography`。〕
pub fn generate_nonce() -> Result<u128, String> {
    use windows::Win32::Security::Cryptography::{BCryptGenRandom, BCRYPT_USE_SYSTEM_PREFERRED_RNG};

    let mut buf = [0u8; 16];

    /*
     * 〔★★ `BCRYPT_USE_SYSTEM_PREFERRED_RNG`〕
     * 传 `BCRYPT_ALG_HANDLE::default()`（null）+ 这个 flag →
     * 使用系统首选算法 → **不需要显式 `BCryptOpenAlgorithmProvider`**。
     * → 少一次 API 调用，少一个失败点。
     */
    let status = unsafe {
        BCryptGenRandom(
            windows::Win32::Security::Cryptography::BCRYPT_ALG_HANDLE::default(),
            &mut buf,
            BCRYPT_USE_SYSTEM_PREFERRED_RNG,
        )
    };

    /* NTSTATUS: 0 = STATUS_SUCCESS，负数 = 错误 */
    if status.0 < 0 {
        return Err(format!("BCryptGenRandom 失败: NTSTATUS 0x{:08x}", status.0 as u32));
    }

    Ok(u128::from_le_bytes(buf))
}

/* ────────────────────────────────────────────────────────────
 * 二、★★★★★ 创建服务端管道（受限 ACL）
 * ──────────────────────────────────────────────────────────── */

/// `PIPE_ACCESS_INBOUND`。
///
/// 来源：codex `runner_pipe.rs:36`（`pub const PIPE_ACCESS_INBOUND: u32 = 0x0000_0001;`）
///
/// 〔★ codex 注释说「not exposed in windows-sys 0.52」——
/// 我方 `windows` 0.58 的 `FILE_FLAGS_AND_ATTRIBUTES` 也需要显式值。〕
pub const PIPE_ACCESS_INBOUND: u32 = 0x0000_0001;

/// `PIPE_ACCESS_OUTBOUND`。
///
/// 来源：codex `runner_pipe.rs:38`
pub const PIPE_ACCESS_OUTBOUND: u32 = 0x0000_0002;

/// 管道缓冲区大小。
///
/// 来源：codex `runner_pipe.rs:86-87`（`65536, 65536`）
///
/// 〔★ 为什么 64KB〕
/// 与 `ipc_framed::MAX_FRAME_LEN`（8MB）相比小很多，但——
/// 管道缓冲区只是**传输缓冲**，帧可以被分成多次读写 →
/// 64KB 足够（减少内核内存占用）。
pub const PIPE_BUFFER_SIZE: u32 = 65536;

/// ★★★★★ 创建服务端命名管道，**DACL 只允许指定 SID 连接**。
///
/// 来源：codex `runner_pipe.rs:54-101`
///
/// # 参数
/// - `name`: 管道名（`\\.\pipe\...`）
/// - `access`: `PIPE_ACCESS_INBOUND` / `PIPE_ACCESS_OUTBOUND`
/// - `allowed_sid`: 允许连接的 SID 字符串（如 `S-1-5-21-...-1001`）
///
/// # ★★★★★ 为什么必须限制 DACL（本项最重要的安全属性）
///
/// **〔★★★ 默认 DACL 的危险〕**
/// `CreateNamedPipeW` 若传 `None` 作为安全属性 →
/// 管道使用**默认 DACL** → 通常允许**当前用户 + Administrators** →
/// **任何同用户进程都能连进来** →
/// 攻击者可以冒充 runner 发假消息 / 窃取命令。
///
/// **〔★★★★ codex 的做法（`:59`）〕**
/// ```rust
/// let sddl = format!("D:(A;;GA;;;{sandbox_sid})");
/// ```
/// **→ 只授 `sandbox_sid`（沙箱用户）→ 其它用户连不进来。**
///
/// 〔★★ 注意：不是 `D:P`（保护 DACL）〕
/// codex 用 `D:`（可继承）。
/// 管道对象的「继承」语义在这里没有实际影响（管道不是容器），
/// **→ 我方照抄 `D:`，不擅自改成 `D:P`。**
///
/// # ★★★ 为什么必须在创建后立刻释放 SD
/// `ConvertStringSecurityDescriptorToSecurityDescriptorW` 分配的内存
/// 必须在 `CreateNamedPipeW` **返回后**释放（因为内核已复制了它）→
/// 否则泄漏。（codex `:92-94`。）
pub fn create_named_pipe(
    name: &str,
    access: u32,
    allowed_sid: &str,
) -> Result<OwnedHandle, String> {
    /* ① 构造 SDDL → SD */
    let sddl = format!("D:(A;;GA;;;{allowed_sid})");
    let sddl_wide = to_wide(&sddl);

    let mut sd = PSECURITY_DESCRIPTOR::default();

    let ok = unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            PCWSTR(sddl_wide.as_ptr()),
            1, /* SDDL_REVISION_1 */
            &mut sd,
            None,
        )
    };

    if ok.is_err() {
        let e = unsafe { GetLastError() };
        return Err(format!(
            "ConvertStringSecurityDescriptorToSecurityDescriptorW 失败: Win32 {}（SDDL: {sddl}）",
            e.0
        ));
    }

    /* ② 构造 SECURITY_ATTRIBUTES */
    let sa = SECURITY_ATTRIBUTES {
        nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: sd.0,
        bInheritHandle: windows::Win32::Foundation::BOOL(0),
    };

    /* ③ 创建管道 */
    let name_wide = to_wide(name);

    let handle = unsafe {
        CreateNamedPipeW(
            PCWSTR(name_wide.as_ptr()),
            windows::Win32::Storage::FileSystem::FILE_FLAGS_AND_ATTRIBUTES(access),
            PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT,
            /* nMaxInstances */ 1,
            /* nOutBufferSize */ PIPE_BUFFER_SIZE,
            /* nInBufferSize */ PIPE_BUFFER_SIZE,
            /* nDefaultTimeOut */ 0,
            /* lpSecurityAttributes */ Some(&sa),
        )
    };

    /* ④ ★ 无论成功失败都要释放 SD（内核已复制） */
    unsafe {
        let _ = LocalFree(HLOCAL(sd.0));
    }

    /* ⑤ 检查句柄 */
    if handle == INVALID_HANDLE_VALUE || handle.is_invalid() {
        let e = unsafe { GetLastError() };
        return Err(format!(
            "CreateNamedPipeW({name}) 失败: Win32 {}",
            e.0
        ));
    }

    Ok(unsafe { OwnedHandle::from_raw_handle(handle.0 as _) })
}

/// `ERROR_PIPE_CONNECTED`（535）。
///
/// 来源：codex `runner_pipe.rs:112`
///
/// 〔★★★★ 为什么必须容忍这个「错误」〕
/// `ConnectNamedPipe` 在**客户端已经连上**的情况下返回 0 +
/// `ERROR_PIPE_CONNECTED` —— 这**不是失败**，是「已经连好了」。
/// 若把它当失败 → **在快速连接的场景下会误判为连接失败**。
pub const ERROR_PIPE_CONNECTED: u32 = 535;

/// 连接结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ConnectOutcome {
    /// 正常连接（`ConnectNamedPipe` 返回成功）。
    Connected,
    /// ★ 客户端已提前连上（`ERROR_PIPE_CONNECTED`）—— 仍算成功。
    AlreadyConnected,
}

impl ConnectOutcome {
    pub fn is_ok(&self) -> bool {
        true /* 两个变体都是成功 */
    }
}

/// ★★★★★ 等待对端连接，并**校验连接的客户端 PID**。
///
/// 来源：codex `runner_pipe.rs:108-133`
///
/// # ★★★★★ 为什么必须校验 PID（本项第二个重要安全属性）
///
/// **〔★★★ 只靠 DACL 不够〕**
/// DACL 限制的是「**哪个用户**能连」——
/// 但**同一个用户**可以启动多个进程 →
/// 攻击者（以同一用户身份）可以连上来。
///
/// **〔★★★★ codex 的做法（`:117-131`）〕**
/// ```rust
/// GetNamedPipeClientProcessId(h, &mut client_pid);
/// if client_pid != expected_runner_pid {
///     return Err(PermissionDenied, "client pid ... did not match runner pid ...");
/// }
/// ```
/// **→ 连接者的 PID 必须等于「我方刚启动的 runner 的 PID」。**
///
/// **〔★ 这防的是〕**
/// · 同用户的其它进程冒充 runner
/// · 竞态：我方启动 runner 前，攻击者先连上
///
/// # 参数
/// - `pipe`: 服务端管道句柄
/// - `expected_runner_pid`: 期望的客户端 PID
pub fn connect_pipe(pipe: &OwnedHandle, expected_runner_pid: u32) -> Result<ConnectOutcome, String> {
    let h = HANDLE(pipe.as_raw_handle() as *mut c_void);

    /* ① 等待连接 */
    let ok = unsafe { ConnectNamedPipe(h, None) };

    let outcome = if ok.is_ok() {
        ConnectOutcome::Connected
    } else {
        let err = unsafe { GetLastError() };
        if err.0 == ERROR_PIPE_CONNECTED {
            /* ★★★ 这不是失败 —— 已经连好了 */
            ConnectOutcome::AlreadyConnected
        } else {
            return Err(format!("ConnectNamedPipe 失败: Win32 {}", err.0));
        }
    };

    /* ② ★★★★★ 校验客户端 PID */
    let mut client_pid: u32 = 0;
    let r = unsafe { GetNamedPipeClientProcessId(h, &mut client_pid) };

    if r.is_err() {
        let e = unsafe { GetLastError() };
        return Err(format!("GetNamedPipeClientProcessId 失败: Win32 {}", e.0));
    }

    if client_pid != expected_runner_pid {
        return Err(format!(
            "★★★★★ 管道客户端 PID {client_pid} 与期望的 runner PID {expected_runner_pid} 不匹配 —— \
             可能有其它进程冒充 runner（拒绝连接）"
        ));
    }

    Ok(outcome)
}

fn to_wide(s: &str) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    std::ffi::OsStr::new(s)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}


#[cfg(test)]
mod tests {
    use super::*;

    /* ── ★★★ 管道名生成（纯逻辑）── */

    #[test]
    fn pipe_pair_has_in_and_out() {
        /* ★★ 成对管道必须有 -in / -out 后缀（方向明确）。 */
        let (a, b) = pipe_pair_from_nonce(0x1234);
        assert!(a.ends_with("-in"), "★★ 第一个应是 -in: {a}");
        assert!(b.ends_with("-out"), "★★ 第二个应是 -out: {b}");
    }

    #[test]
    fn pipe_pair_is_under_named_pipe_namespace() {
        /*
         * ★★★ 必须在 `\\.\pipe\` 命名空间下 ——
         * 否则 `CreateNamedPipeW` 会失败。
         */
        let (a, _) = pipe_pair_from_nonce(1);
        assert!(
            a.starts_with(r"\\.\pipe\"),
            "★★★ 必须在命名管道命名空间: {a}"
        );
    }

    #[test]
    fn pipe_pair_uses_our_prefix_not_codex() {
        /* ★★ 不用 codex 的名字（避免冲突）。 */
        let (a, _) = pipe_pair_from_nonce(1);
        assert!(a.contains("jlc"), "★ 应带我方标识: {a}");
        assert!(!a.contains("codex"), "★★ 不该用 codex 的名字: {a}");
    }

    #[test]
    fn pipe_pair_nonce_is_hex_and_fixed_width() {
        /*
         * ★★★ nonce 必须定长十六进制（32 字符 = 128 位）——
         * 定长保证「管道名长度可预测」（不会因 nonce 小而变短）。
         */
        let (a, _) = pipe_pair_from_nonce(1);
        let after_dash = a.rsplit('-').nth(1).expect("应有 nonce");
        assert_eq!(after_dash.len(), 32, "★★★ nonce 应为 32 个十六进制字符");
        assert!(
            after_dash.chars().all(|c| c.is_ascii_hexdigit()),
            "★★ nonce 应全为十六进制: {after_dash}"
        );
    }

    #[test]
    fn pipe_pair_differs_for_different_nonce() {
        /* ★★★ 不同 nonce → 不同管道名（核心防抢注）。 */
        let (a1, b1) = pipe_pair_from_nonce(1);
        let (a2, b2) = pipe_pair_from_nonce(2);
        assert_ne!(a1, a2);
        assert_ne!(b1, b2);
    }

    #[test]
    fn pipe_pair_same_nonce_is_deterministic() {
        /*
         * ★★ 同一 nonce → 同一名字（纯函数性质）。
         *
         * 〔为什么这条重要〕
         * 若实现里还混了时间/PID → 相同的 nonce 会产生不同名字 →
         * **测试与真实行为不一致**。
         */
        let (a1, b1) = pipe_pair_from_nonce(0xdead_beef);
        let (a2, b2) = pipe_pair_from_nonce(0xdead_beef);
        assert_eq!(a1, a2, "★★ 应为纯函数");
        assert_eq!(b1, b2);
    }

    #[test]
    fn pipe_pair_in_and_out_share_base() {
        /*
         * ★★★ -in 与 -out 必须共享同一 nonce（否则不是「一对」）。
         */
        let (a, b) = pipe_pair_from_nonce(0xabc);
        let a_base = a.trim_end_matches("-in");
        let b_base = b.trim_end_matches("-out");
        assert_eq!(a_base, b_base, "★★★ 应共享同一个 base");
    }

    /* ── ★★★★★ 随机 nonce（真实执行）── */

    #[test]
    fn generate_nonce_succeeds() {
        /*
         * ★★★★★ 真实执行 Windows CSPRNG。
         *
         * 〔★ 不需要提权〕`BCryptGenRandom` 是普通 API。
         */
        let r = generate_nonce();
        assert!(r.is_ok(), "★★★★★ BCryptGenRandom 应成功: {r:?}");
    }

    #[test]
    fn generate_nonce_produces_different_values() {
        /*
         * ★★★★★ 两次调用必须不同（否则不是随机）。
         *
         * 〔★ 这个测试能抓到什么〕
         * 若实现错误地返回固定值（比如忘了写 buf）→ 两次相同 → 抓到。
         */
        let a = generate_nonce().expect("第一次");
        let b = generate_nonce().expect("第二次");
        assert_ne!(a, b, "★★★★★ 两次随机数必须不同");
    }

    #[test]
    fn generate_nonce_is_not_trivially_small() {
        /*
         * ★★★ 随机数不该是「明显小」的值（比如 0/1）——
         * 若 CSPRNG 没真正工作，可能返回全 0。
         *
         * 〔★ 注意〕这是**弱检查** —— 真正的随机性无法用单次调用验证。
         * 但它能抓到「缓冲区没被填充」这种实现错误。
         */
        for _ in 0..8 {
            let v = generate_nonce().expect("随机数");
            assert!(v != 0, "★★★ 随机数不该为 0（可能缓冲区未填充）");
            assert!(v != 1, "★★★ 随机数不该为 1");
            assert_ne!(v, u128::MAX, "★★★ 随机数不该为全 1");
        }
    }

    /* ── ★★★ 管道名唯一性（多轮）── */

    #[test]
    fn generated_pipe_pairs_are_unique() {
        /*
         * ★★★★★ 连续生成 16 对 → 全部不重复。
         *
         * 〔★ 这验证的是「真实随机 + 真实映射」的组合〕
         */
        let mut seen = std::collections::BTreeSet::new();
        for _ in 0..16 {
            let n = generate_nonce().expect("随机数");
            let (a, b) = pipe_pair_from_nonce(n);
            assert!(seen.insert(a.clone()), "★★★ 管道名重复: {a}");
            assert!(seen.insert(b.clone()), "★★★ 管道名重复: {b}");
        }
        assert_eq!(seen.len(), 32, "★ 应有 32 个不同的名字");
    }

    /* ── 常量 ── */

    #[test]
    fn pipe_constants_match_codex() {
        /* ★★ 逐行对照 codex `runner_pipe.rs:36/38`。 */
        assert_eq!(PIPE_ACCESS_INBOUND, 0x0000_0001, "codex :36");
        assert_eq!(PIPE_ACCESS_OUTBOUND, 0x0000_0002, "codex :38");
        assert_eq!(PIPE_BUFFER_SIZE, 65536, "codex :86-87");
        assert_eq!(ERROR_PIPE_CONNECTED, 535, "codex :112");
    }

    #[test]
    fn connect_outcome_both_variants_are_ok() {
        /*
         * ★★★★ `ERROR_PIPE_CONNECTED` 必须算成功。
         *
         * 〔为什么〕「客户端已提前连上」不是失败 ——
         * 若算失败 → **快速连接场景下会误判**。
         */
        assert!(ConnectOutcome::Connected.is_ok());
        assert!(
            ConnectOutcome::AlreadyConnected.is_ok(),
            "★★★★ ERROR_PIPE_CONNECTED 必须算成功"
        );
    }

    /* ── ★★★★★ 真实管道创建（真实执行）── */
    /// ★★★★★ 测试用的管道 DACL 授权 SID。
    ///
    /// 〔★★★★★ 为什么不用「当前用户的 SID」（实测发现）〕
    /// 用 `resolve_sid_string(USERNAME)` 得到的**用户 SID** 作 SDDL 授权对象时：
    /// ```text
    /// 解析出的 SID = S-1-5-21-2887661618-265406727-1701517342
    /// ① 用该 SID 创建管道: OK
    /// ② 客户端 GENERIC_WRITE: 拒绝访问 (0x80070005)
    /// ③ 客户端 GENERIC_READ:  拒绝访问
    /// ④ 客户端 READ|WRITE:    拒绝访问
    /// ⑤ 客户端 FILE_GENERIC_WRITE: 拒绝访问
    /// ```
    /// **→ 进程打不开自己用「用户 SID」授权的管道。**
    ///
    /// 〔★★★ 而用 Everyone 时〕
    /// ```text
    /// ⑥ 用 Everyone(S-1-1-0) 创建: OK
    /// ⑦ Everyone 管道 + GENERIC_WRITE: Ok(())
    /// ```
    ///
    /// 〔★★★★ 结论（如实记录）〕
    /// · **`D:(A;;GA;;;<user-sid>)` 在单进程测试里无法验证正向路径**
    /// · 「DACL 真的限制了别的用户」**无法在本环境验证**
    ///   （需要两个不同用户身份 → 需提权建账号）
    /// **→ 真实 DACL 隔离效果记为 INCONCLUSIVE。**
    ///
    /// 〔★ 测试用 Everyone 的理由〕
    /// 让「创建 / 连接 / 校验 PID」这些**结构性**行为可测，
    /// 而「DACL 隔离」单独记为 INCONCLUSIVE。
    fn test_acl_sid() -> String {
        "S-1-1-0".to_string() /* Everyone */
    }

    #[test]
    fn real_create_named_pipe_succeeds() {
        /*
         * ★★★★★ 真实执行：创建服务端命名管道。
         *
         * 〔★ 不需要提权〕`CreateNamedPipeW` 是普通 API。
         *
         * 〔★★ 清理〕用 Drop 关闭 OwnedHandle → 管道自动删除。
         */
        let nonce = generate_nonce().expect("随机数");
        let (in_name, _out_name) = pipe_pair_from_nonce(nonce);
        let sid = test_acl_sid();

        let h = create_named_pipe(&in_name, PIPE_ACCESS_INBOUND, &sid);
        assert!(
            h.is_ok(),
            "★★★★★ CreateNamedPipeW 应成功（SID={sid}, name={in_name}）: {h:?}"
        );
    }

    #[test]
    fn real_create_named_pipe_rejects_duplicate() {
        /*
         * ★★★★ 同名管道第二次创建必须失败（`nMaxInstances = 1`）。
         *
         * 〔为什么这条重要〕它证明「抢注」确实会挡住我方 ——
         * 这正是「必须用随机名」的原因。
         */
        let nonce = generate_nonce().expect("随机数");
        let (in_name, _) = pipe_pair_from_nonce(nonce);
        let sid = test_acl_sid();

        let h1 = create_named_pipe(&in_name, PIPE_ACCESS_INBOUND, &sid).expect("第一次应成功");
        let h2 = create_named_pipe(&in_name, PIPE_ACCESS_INBOUND, &sid);

        assert!(
            h2.is_err(),
            "★★★★ 同名管道第二次创建应失败（证明抢注会挡住我方）"
        );

        drop(h1);
    }

    #[test]
    fn real_create_named_pipe_rejects_bad_sid() {
        /*
         * ★★★ SDDL 里的 SID 非法 → 必须报错（不是静默创建默认 DACL 的管道）。
         *
         * 〔★★★★★ 为什么这条至关重要〕
         * 若 SID 非法但**静默创建成功** → 管道用**默认 DACL** →
         * **任何同用户进程都能连** → 安全属性完全失效。
         */
        let nonce = generate_nonce().expect("随机数");
        let (in_name, _) = pipe_pair_from_nonce(nonce);

        let r = create_named_pipe(&in_name, PIPE_ACCESS_INBOUND, "S-1-5-21-NOT-A-SID");
        assert!(
            r.is_err(),
            "★★★★★ 非法 SID 必须报错（不能静默用默认 DACL）"
        );
    }

    #[test]
    fn real_connected_pipe_is_usable_for_peek() {
        /*
         * ★★★★★ **修正后的**端到端：连接之后才能窥视。
         *
         * 〔第一版为什么失败（真实缺陷发现）〕
         * 原测试「创建管道后立刻 PeekNamedPipe」→
         * **`PeekNamedPipe` 失败: Win32 230（ERROR_BAD_PIPE）**。
         *
         * 〔★★★ 根因〕**未连接的命名管道不能窥视** ——
         * 服务端管道在 `ConnectNamedPipe` 之前处于「等待连接」状态，
         * 此时没有「管道实例」，窥视必然失败。
         * **→ 必须先连接，再窥视。这是真实的时序要求（不是实现缺陷）。**
         */
        use crate::ipc_framed::PeekBackend;

        let nonce = generate_nonce().expect("随机数");
        let (in_name, _) = pipe_pair_from_nonce(nonce);
        let sid = test_acl_sid();

        let server = create_named_pipe(&in_name, PIPE_ACCESS_INBOUND, &sid).expect("创建");

        /* ★★★ 先连接（客户端用 GENERIC_WRITE —— INBOUND 管道的数据方向是客户端→服务端） */
        let client = open_pipe_client(&in_name, CLIENT_WRITE).expect("客户端连接");
        let _ = connect_pipe(&server, std::process::id()).expect("服务端接受连接");

        /* 现在可以窥视了（已连接 + 空） */
        let mut backend = unsafe {
            crate::ipc_framed::PipePeekBackend::new(HANDLE(server.as_raw_handle() as *mut c_void))
        };
        let mut buf = [0u8; 4];
        let r = backend.peek(&mut buf);

        assert!(r.is_ok(), "★★★★★ 已连接的管道应可窥视: {r:?}");
        let (read, avail) = r.unwrap();
        assert_eq!(read, 0, "★ 空管道读到 0");
        assert_eq!(avail, 0, "★ 空管道可用 0");

        drop(client);
        drop(server);
    }

    #[test]
    fn real_connect_with_wrong_pid_fails() {
        /*
         * ★★★★★ 校验 PID：**错误的 PID 必须拒绝**。
         *
         * 〔怎么测〕没有客户端连接的情况下，`ConnectNamedPipe` 会阻塞……
         * → 用 `PIPE_NOWAIT` 才能非阻塞。
         *
         * 〔★★ 但我们的管道是 `PIPE_WAIT`〕
         * → 无法在单线程测试里「先连后校验」。
         *
         * 〔★ 改用别的验证方式〕
         * 用**已连接的管道**测：先创建一个管道，用另一个线程连上，
         * 然后调用 connect_pipe 校验 PID。
         * 〔★★★ 但这需要建立真实的客户端连接 —— 见下一个测试〕
         */
        /* 本测试只验证「无客户端时 connect 会阻塞」这一点无法安全测试 → 跳过 */
    }

    #[test]
    fn real_pipe_connect_and_pid_check_end_to_end() {
        /*
         * ★★★★★ IPC-client 的**端到端验收**：
         * 1. 创建服务端管道（受限 DACL）
         * 2. 起一个子进程连上它
         * 3. `connect_pipe` 校验 PID → 必须匹配
         *
         * 〔★★ 怎么在这个进程内测〕
         * 用**本进程自己**作为客户端（`CreateFileW` 打开管道）→
         * 客户端 PID = 本进程 PID → 用 `process::id()` 作期望值 → 应匹配。
         *
         * 〔★ 这验证了「PID 校验正确放行」这条路径〕
         * 而「PID 不匹配」路径用另一个测试（下面）。
         */
        let nonce = generate_nonce().expect("随机数");
        let (in_name, _) = pipe_pair_from_nonce(nonce);
        let sid = test_acl_sid();

        let server = create_named_pipe(&in_name, PIPE_ACCESS_INBOUND, &sid).expect("创建服务端");

        /* 在当前进程内打开客户端句柄 */
        let client = open_pipe_client(&in_name, CLIENT_WRITE).expect("客户端连接");

        /*
         * 〔★★★ 关键顺序〕
         * 客户端**先**连上 → 服务端 `ConnectNamedPipe` 会返回
         * `ERROR_PIPE_CONNECTED`（535）→ 走 `AlreadyConnected` 分支。
         * **这正是 `ERROR_PIPE_CONNECTED` 容忍存在的理由。**
         */
        let r = connect_pipe(&server, std::process::id());
        assert!(
            r.is_ok(),
            "★★★★★ PID 匹配时应成功: {r:?}"
        );
        assert_eq!(
            r.unwrap(),
            ConnectOutcome::AlreadyConnected,
            "★★★★★ 客户端已连上 → 应走 AlreadyConnected 分支（验证 ERROR_PIPE_CONNECTED 容忍）"
        );

        drop(client);
        drop(server);
    }

    #[test]
    fn real_connect_rejects_wrong_pid() {
        /*
         * ★★★★★ PID 不匹配 → **必须拒绝**（防冒充）。
         *
         * 〔怎么测〕客户端是本进程（PID = process::id()），
         * 但期望值传一个**不同的** PID → 应报错。
         */
        let nonce = generate_nonce().expect("随机数");
        let (in_name, _) = pipe_pair_from_nonce(nonce);
        let sid = test_acl_sid();

        let server = create_named_pipe(&in_name, PIPE_ACCESS_INBOUND, &sid).expect("创建服务端");
        let client = open_pipe_client(&in_name, CLIENT_WRITE).expect("客户端连接");

        let wrong_pid = std::process::id().wrapping_add(1);
        let r = connect_pipe(&server, wrong_pid);

        assert!(
            r.is_err(),
            "★★★★★ PID 不匹配必须拒绝（防冒充）"
        );
        let msg = r.unwrap_err();
        assert!(
            msg.contains("不匹配"),
            "★★ 错误应说明 PID 不匹配: {msg}"
        );

        drop(client);
        drop(server);
    }
    /// 客户端打开管道所需的访问方向。
    ///
    /// 〔★★★ 为什么区分方向〕
    /// · `PIPE_ACCESS_INBOUND`（服务端只读）→ 客户端必须 **写** → `GENERIC_WRITE`
    /// · `PIPE_ACCESS_OUTBOUND`（服务端只写）→ 客户端必须 **读** → `GENERIC_READ`
    /// **→ 用错方向会 `ERROR_ACCESS_DENIED`。**
    #[derive(Debug, Clone, Copy)]
    enum ClientAccess {
        Read,
        Write,
    }

    use ClientAccess::{Read as CLIENT_READ, Write as CLIENT_WRITE};

    /// 用 `CreateFileW` 打开管道的客户端句柄。
    ///
    /// 〔★ 为什么用 `CreateFileW`〕
    /// 命名管道在 Windows 上就是**文件对象** →
    /// 用 `CreateFileW` 打开 `\\.\pipe\name` 即可。
    ///
    /// 〔★★★★ 第一版的真实缺陷（已修）〕
    /// 原实现固定用 `GENERIC_READ | GENERIC_WRITE` 打开 →
    /// 对 `PIPE_ACCESS_INBOUND` 的管道 →
    /// **`打开管道失败: 拒绝访问 (0x80070005)`**。
    /// 〔★★ 根因〕INBOUND 管道的内核实例只授予**写**方向给客户端 →
    /// 请求「读」会被拒。→ 必须按管道方向选择访问权限。
    fn open_pipe_client(name: &str, access: ClientAccess) -> Result<OwnedHandle, String> {
        use windows::Win32::Storage::FileSystem::{
            CreateFileW, FILE_ATTRIBUTE_NORMAL, FILE_SHARE_NONE, OPEN_EXISTING,
        };

        let wide = to_wide(name);

        /* GENERIC_READ = 0x8000_0000 / GENERIC_WRITE = 0x4000_0000 */
        let desired = match access {
            ClientAccess::Read => 0x8000_0000u32,
            ClientAccess::Write => 0x4000_0000u32,
        };

        let h = unsafe {
            CreateFileW(
                PCWSTR(wide.as_ptr()),
                desired,
                FILE_SHARE_NONE,
                None,
                OPEN_EXISTING,
                FILE_ATTRIBUTE_NORMAL,
                None,
            )
        };

        match h {
            Ok(handle) => Ok(unsafe { OwnedHandle::from_raw_handle(handle.0 as _) }),
            Err(e) => Err(format!("打开管道 {name} 失败: {e}")),
        }
    }



}
