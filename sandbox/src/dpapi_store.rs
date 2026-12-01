//! I2：DPAPI 加密存储沙箱账号密码。
//!
//! 〔为什么需要〕
//! 沙箱账号的密码必须**跨进程、跨会话**使用：
//!   安装时（提权）：建账号 → 设密码 P
//!   运行时（非提权）：`LogonUser(账号, P)` 拿令牌
//! → P 必须落盘，否则运行时拿不到。
//!
//! 明文落盘的风险：同机其它进程能读、备份泄露、误分享。
//! → 必须加密，且**加密密钥不能也在磁盘上**（否则等于没加密）。
//! **DPAPI 正是这个**：密钥由 Windows 从用户/机器凭据派生，不落盘。
//!
//! 〔源码依据〕
//! codex-rs/windows-sandbox-rs/src/dpapi.rs（82 行全文）
//!
//! 〔实测依据（probe_dpapi / probe_dpapi_scope）〕
//!   ① 两种作用域都能 round-trip
//!   ② ★**交叉解密也成功** —— blob 自带作用域标记，解密 flag 不影响
//!      ⇒ 作用域的区别在**加密时**，不在解密 flag
//!   ③ 每次加密结果不同（含随机盐）
//!   ④ ★篡改检测：偏移 15 不触发；偏移 20/123/226/245 全部触发 err=13
//!      ⇒ DPAPI 确有完整性校验，只是头部某些字节不在校验范围
//!   ⑤ blob **不含明文 SID**（DPAPI 用 SID 派生密钥，不嵌入）
//!   ⑥ 用户级与机器级 blob 161/230 字节不同 → 作用域确实影响加密
//!   ⑦ ⚠️「提权进程能否解密非提权进程的用户级 blob」**本机无法验证**（当前会话全未提权）
//!
//! 〔★★★ 因 ⑦ 而修正的作用域取舍〕
//! 我原设计想用**用户级**（更安全），理由是「我们的安装与运行是同一用户」。
//! 但「跨完整性级别可用」**未验证**；若不可用，**整个提权路径会崩**
//! （安装时提权加密 → 运行时非提权解密失败 → 拿不到密码 → 无法 LogonUser）。
//! → **默认机器级（照 codex，有生产证据）**，但提供配置项可切用户级。
//! → 如实标注：机器级 = **本机任何用户都能解密**，是为跨上下文可用牺牲保密性。

use std::ffi::c_void;

use windows::Win32::Foundation::{GetLastError, HLOCAL, LocalFree};
use windows::Win32::Security::Cryptography::{
    CRYPT_INTEGER_BLOB, CRYPTPROTECT_LOCAL_MACHINE, CRYPTPROTECT_UI_FORBIDDEN,
    CryptProtectData, CryptUnprotectData,
};

/// DPAPI 的作用域。
///
/// 〔为什么做成可配置〕
/// 见模块注释 §⑦：机器级是「跨完整性级别可用」的保守选择，
/// 但用户级更安全。让调用方按场景选。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DpapiScope {
    /// 机器级：**本机任何用户都能解密**。
    ///
    /// 来源：codex `dpapi.rs:36`（`CRYPTPROTECT_LOCAL_MACHINE`）
    /// 注释：「Use machine scope so elevated and non-elevated processes can decrypt.」
    ///
    /// **这是我们默认的** —— 因为「用户级能否跨完整性级别」本机无法验证。
    Machine,
    /// 用户级：只有**同一用户**能解密（更安全）。
    ///
    /// ⚠️ 本机**未验证**它能否跨完整性级别（提权 ↔ 非提权）解密。
    /// → 只有在确认不需要跨完整性级别时才使用。
    User,
}

impl DpapiScope {
    fn flags(self) -> u32 {
        match self {
            DpapiScope::Machine => CRYPTPROTECT_UI_FORBIDDEN | CRYPTPROTECT_LOCAL_MACHINE,
            DpapiScope::User => CRYPTPROTECT_UI_FORBIDDEN,
        }
    }
}

/// 加密后的 blob（密文，不需要清零）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProtectedBlob(Vec<u8>);

impl ProtectedBlob {
    pub fn as_bytes(&self) -> &[u8] {
        &self.0
    }
    pub fn into_bytes(self) -> Vec<u8> {
        self.0
    }
    pub fn from_bytes(bytes: Vec<u8>) -> Self {
        Self(bytes)
    }
    pub fn len(&self) -> usize {
        self.0.len()
    }
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

/// 明文密码。**Drop 时清零。**
///
/// 〔为什么必须显式清零（codex 缺此加固）〕
/// `Vec<u8>` 的 Drop 只释放内存，不写零。
/// 那些字节可能留在堆页里，被后续分配读到。
///
/// 〔为什么用 `write_volatile`〕
/// 编译器可能把「写零后立即释放」优化掉（死存储消除）。
/// `write_volatile` 阻止优化。
///
/// 来源：我方对 codex 的加固（codex `dpapi.rs` 直接返回 `Vec<u8>`）
#[derive(Clone, PartialEq, Eq)]
pub struct SecretBytes(Vec<u8>);

impl SecretBytes {
    pub fn new(bytes: Vec<u8>) -> Self {
        Self(bytes)
    }

    pub fn as_bytes(&self) -> &[u8] {
        &self.0
    }

    pub fn len(&self) -> usize {
        self.0.len()
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    /// 转成 UTF-8 字符串（密码是我们生成的 ASCII，安全）。
    ///
    /// 〔为什么返回 String 而不是 &str〕
    /// 密码要转成 wide（`Vec<u16>`）传给 `LogonUserW` ——
    /// 中间需要拥有所有权。
    /// ⚠️ 调用方要尽快用掉并 `drop`（String 不清零 —— 这是已知短板，见 §遗留）。
    pub fn to_string_lossy(&self) -> String {
        String::from_utf8_lossy(&self.0).into_owned()
    }
}

impl Drop for SecretBytes {
    fn drop(&mut self) {
        for b in self.0.iter_mut() {
            // SAFETY: 只写自己的缓冲区
            unsafe { std::ptr::write_volatile(b, 0) };
        }
        // 编译器屏障：确保上面的清零不被优化掉
        std::sync::atomic::compiler_fence(std::sync::atomic::Ordering::SeqCst);
    }
}

impl std::fmt::Debug for SecretBytes {
    /// 〔为什么手写 Debug〕
    /// 防止密码进日志。只打印长度。
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "SecretBytes(<{} 字节，已隐藏>)", self.0.len())
    }
}

fn make_blob(data: &[u8]) -> CRYPT_INTEGER_BLOB {
    CRYPT_INTEGER_BLOB {
        cbData: data.len() as u32,
        pbData: data.as_ptr() as *mut u8,
    }
}

/// 加密。
///
/// 来源：codex `dpapi.rs:20`（`protect`）
///
/// 〔熵（entropy）〕
/// codex 不用熵（传 `null`）。
/// 我方支持可选熵 —— 见 `derive_entropy`。
///
/// 〔为什么要 `CRYPTPROTECT_UI_FORBIDDEN`〕
/// DPAPI 默认**可能弹 UI** 要求额外凭据（如智能卡 PIN）。
/// 在无 UI 的进程里弹 UI → **挂起**。
/// → `UI_FORBIDDEN` 让它失败而不是挂起。
/// **这是必须的**（我们的沙箱 exe 可能在没有交互式桌面的上下文里跑）。
pub fn protect(data: &[u8], scope: DpapiScope, entropy: Option<&[u8]>) -> Result<ProtectedBlob, String> {
    let mut in_blob = make_blob(data);
    let mut out_blob = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: std::ptr::null_mut(),
    };

    let mut entropy_blob = entropy.map(make_blob);
    let entropy_opt: Option<*const CRYPT_INTEGER_BLOB> = entropy_blob.as_ref().map(|b| b as *const _);

    let ok = unsafe {
        CryptProtectData(
            &in_blob,
            windows::core::PCWSTR::null(),
            entropy_opt,
            None,
            None,
            scope.flags(),
            &mut out_blob,
        )
    };

    if ok.is_err() {
        let e = unsafe { GetLastError() };
        return Err(format!("CryptProtectData 失败: err={}", e.0));
    }

    let bytes =
        unsafe { std::slice::from_raw_parts(out_blob.pbData, out_blob.cbData as usize) }.to_vec();

    /* 密文不需要清零，但缓冲要释放 */
    unsafe {
        if !out_blob.pbData.is_null() {
            let _ = LocalFree(HLOCAL(out_blob.pbData as *mut c_void));
        }
    }

    Ok(ProtectedBlob(bytes))
}

/// 解密。
///
/// 来源：codex `dpapi.rs:50`（`unprotect`）
///
/// 〔★★ 实测②：解密 flag 不影响〕
/// 机器级加密的 blob 用用户级 flag 也能解开（反之亦然）。
/// → 因为 blob 自带作用域标记。
/// → 但**我们仍然传对应 scope**（语义清晰，且若将来 Windows 改行为不会错）。
///
/// 〔★★ 实测④：篡改检测存在但非全覆盖〕
/// 改偏移 20+ 会触发 err=13（`ERROR_INVALID_DATA`）；改偏移 15 不触发。
/// → **不能假设「任何篡改都被检测」**。
///
/// 〔★ 我方加固：`LocalFree` 前清零〕
/// DPAPI 解密的输出缓冲里是**明文密码**。
/// codex 直接 `LocalFree` → 明文残留在堆里。
/// 我方先 `SecureZeroMemory` 再释放。
pub fn unprotect(
    blob: &[u8],
    scope: DpapiScope,
    entropy: Option<&[u8]>,
) -> Result<SecretBytes, String> {
    let mut in_blob = make_blob(blob);
    let mut out_blob = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: std::ptr::null_mut(),
    };

    let mut entropy_blob = entropy.map(make_blob);
    let entropy_ptr: *const CRYPT_INTEGER_BLOB = match entropy_blob.as_mut() {
        Some(b) => b as *const _,
        None => std::ptr::null(),
    };

    /*
     * 〔签名（实测确认，windows-0.58）〕
     * CryptUnprotectData(
     *   pdatain, ppszdatadescr: Option<*mut PWSTR>, poptionalentropy,
     *   pvreserved, ppromptstruct, dwflags, pdataout) -> Result<()>
     *
     * 第二个参数是 Option<*mut PWSTR> —— 传 None 表示"不接收描述文本"。
     */
    let ok = unsafe {
        CryptUnprotectData(
            &in_blob,
            None,
            Some(entropy_ptr),
            None,
            None,
            scope.flags(),
            &mut out_blob,
        )
    };

    if ok.is_err() {
        let e = unsafe { GetLastError() };
        return Err(format!("CryptUnprotectData 失败: err={}", e.0));
    }

    let bytes =
        unsafe { std::slice::from_raw_parts(out_blob.pbData, out_blob.cbData as usize) }.to_vec();

    /* ★★★ 我方加固：清零 DPAPI 分配的缓冲，再释放 */
    unsafe {
        if !out_blob.pbData.is_null() {
            let len = out_blob.cbData as usize;
            for i in 0..len {
                std::ptr::write_volatile(out_blob.pbData.add(i), 0);
            }
            std::sync::atomic::compiler_fence(std::sync::atomic::Ordering::SeqCst);
            let _ = LocalFree(HLOCAL(out_blob.pbData as *mut c_void));
        }
    }

    Ok(SecretBytes(bytes))
}

/// 从账号名派生熵。
///
/// 〔为什么加熵（codex 不加）〕
/// 熵是 DPAPI 的「附加密钥」：解密时必须提供同样的熵。
/// → 把密码与「这个账号」绑定，别的程序即使拿到 blob 也解不了。
///
/// 〔怎么解决「熵本身要存在哪」〕
/// 不存 —— 从**可复算的输入**派生：
///   · 账号名（blob 文件名里可能有，不算秘密）
///   · 机器 GUID（注册表 `HKLM\SOFTWARE\Microsoft\Cryptography\MachineGuid`）
///
/// ⚠️ **诚实标注：这不是强防护**
/// MachineGuid 普通用户可以读。
/// 熵只是**提高门槛**，不是密码学保证。
/// **真正的保护来自「DPAPI 作用域 + 文件 ACL」。**
///
/// ⚠️ 若读不到 MachineGuid → 退化为「只用账号名」（仍然比无熵好）。
pub fn derive_entropy(account_name: &str) -> Vec<u8> {
    let machine_guid = read_machine_guid().unwrap_or_default();
    let mut out = Vec::with_capacity(account_name.len() + machine_guid.len() + 16);
    out.extend_from_slice(b"jlc-dpapi-entropy-v1:");
    out.extend_from_slice(account_name.as_bytes());
    out.push(0);
    out.extend_from_slice(machine_guid.as_bytes());
    out
}

/// 读 `HKLM\SOFTWARE\Microsoft\Cryptography\MachineGuid`。
///
/// 〔为什么用注册表〕
/// 它是每台机器唯一的、安装时生成的 GUID，不需要提权即可读。
fn read_machine_guid() -> Option<String> {
    use windows::core::PCWSTR;
    use windows::Win32::System::Registry::{
        HKEY, HKEY_LOCAL_MACHINE, KEY_READ, KEY_WOW64_64KEY, RegCloseKey, RegQueryValueExW,
        RegOpenKeyExW, REG_SZ,
    };

    let sub = r"SOFTWARE\Microsoft\Cryptography";
    let sub_w: Vec<u16> = sub.encode_utf16().chain(std::iter::once(0)).collect();
    let value_w: Vec<u16> = "MachineGuid"
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();

    unsafe {
        let mut key = HKEY::default();
        let st = RegOpenKeyExW(
            HKEY_LOCAL_MACHINE,
            PCWSTR(sub_w.as_ptr()),
            0,
            KEY_READ | KEY_WOW64_64KEY,
            &mut key,
        );
        if st.0 != 0 {
            return None;
        }

        let mut buf = vec![0u8; 256];
        let mut len = buf.len() as u32;
        let mut ty = REG_SZ;
        let q = RegQueryValueExW(
            key,
            PCWSTR(value_w.as_ptr()),
            None,
            Some(&mut ty),
            Some(buf.as_mut_ptr()),
            Some(&mut len),
        );
        let _ = RegCloseKey(key);
        if q.0 != 0 || len < 2 {
            return None;
        }

        buf.truncate(len as usize);
        /* REG_SZ 是 UTF-16，去掉尾部 NUL */
        let units: Vec<u16> = buf
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .take_while(|&u| u != 0)
            .collect();
        if units.is_empty() {
            return None;
        }
        Some(String::from_utf16_lossy(&units))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PASSWORD: &[u8] = b"JlcSandboxPw!123";

    /* ── 基本 round-trip ── */

    #[test]
    fn machine_scope_roundtrip() {
        let blob = protect(PASSWORD, DpapiScope::Machine, None).expect("加密应成功");
        let back = unprotect(blob.as_bytes(), DpapiScope::Machine, None).expect("解密应成功");
        assert_eq!(back.as_bytes(), PASSWORD, "★ 还原必须与原文一致");
    }

    #[test]
    fn user_scope_roundtrip() {
        let blob = protect(PASSWORD, DpapiScope::User, None).expect("加密应成功");
        let back = unprotect(blob.as_bytes(), DpapiScope::User, None).expect("解密应成功");
        assert_eq!(back.as_bytes(), PASSWORD);
    }

    /* ── ★★ 实测②：解密 flag 不影响 ── */

    #[test]
    fn cross_scope_decrypt_works() {
        /*
         * 〔实测②（probe_dpapi）〕
         * 机器级 blob 用用户级 flag 解 → **成功**。
         * 因为 DPAPI blob 自带作用域标记。
         *
         * 〔本测试钉住这个行为〕
         * 若将来 Windows 改成「解密必须匹配作用域」，本测试会失败并提醒我们。
         */
        let blob = protect(PASSWORD, DpapiScope::Machine, None).expect("加密");
        let back = unprotect(blob.as_bytes(), DpapiScope::User, None);
        assert!(
            back.is_ok(),
            "★★ 实测：blob 自带作用域标记，用户级 flag 也能解机器级 blob，实际 {:?}",
            back.err()
        );
        assert_eq!(back.unwrap().as_bytes(), PASSWORD);
    }

    /* ── ★ 随机性 ── */

    #[test]
    fn same_plaintext_produces_different_blobs() {
        /* 实测③：每次加密结果不同（含随机盐） */
        let a = protect(PASSWORD, DpapiScope::Machine, None).expect("加密");
        let b = protect(PASSWORD, DpapiScope::Machine, None).expect("加密");
        assert_ne!(
            a.as_bytes(),
            b.as_bytes(),
            "★ 同一明文两次加密必须得到不同 blob（随机盐）"
        );
        assert_eq!(a.len(), b.len(), "长度应相同");
    }

    /* ── ★★ 篡改检测 ── */

    #[test]
    fn tampering_at_body_offset_fails() {
        /*
         * 〔实测④（probe_dpapi）〕
         * 改偏移 20 / 123 / 226 / 245 → 全部 err=13 (ERROR_INVALID_DATA)。
         * 改偏移 15 → 不触发（头部未校验区）。
         *
         * → 我们测「body 区」（偏移 20 起）必须失败。
         */
        let mut blob = protect(PASSWORD, DpapiScope::Machine, None).expect("加密");
        let mut bytes = blob.into_bytes();
        assert!(bytes.len() > 21);
        bytes[20] ^= 0xFF;
        let r = unprotect(&bytes, DpapiScope::Machine, None);
        assert!(
            r.is_err(),
            "★ 篡改 body 区（偏移 20）后解密必须失败（DPAPI 有完整性校验）"
        );
        blob = ProtectedBlob::from_bytes(bytes);
        let _ = blob;
    }

    /* ── ★ 熵 ── */

    #[test]
    fn entropy_roundtrip() {
        let ent = derive_entropy("JlcSandboxOffline");
        let blob = protect(PASSWORD, DpapiScope::Machine, Some(&ent)).expect("加密");
        let back = unprotect(blob.as_bytes(), DpapiScope::Machine, Some(&ent)).expect("解密");
        assert_eq!(back.as_bytes(), PASSWORD);
    }

    #[test]
    fn wrong_entropy_fails() {
        /*
         * 〔为什么这个测试重要〕
         * 加熵的意义就是「别的程序即使拿到 blob 也解不了」。
         * 若用错误熵能解开 → 熵没起作用。
         */
        let ent = derive_entropy("JlcSandboxOffline");
        let blob = protect(PASSWORD, DpapiScope::Machine, Some(&ent)).expect("加密");

        let wrong = derive_entropy("JlcSandboxOnline");
        let r = unprotect(blob.as_bytes(), DpapiScope::Machine, Some(&wrong));
        assert!(
            r.is_err(),
            "★★ 错误熵必须解密失败（否则熵不起作用）"
        );
    }

    #[test]
    fn missing_entropy_fails_when_encrypted_with_entropy() {
        let ent = derive_entropy("JlcSandboxOffline");
        let blob = protect(PASSWORD, DpapiScope::Machine, Some(&ent)).expect("加密");
        let r = unprotect(blob.as_bytes(), DpapiScope::Machine, None);
        assert!(r.is_err(), "加熵加密的 blob 不带熵应解不开");
    }

    #[test]
    fn entropy_differs_for_different_accounts() {
        let a = derive_entropy("Offline");
        let b = derive_entropy("Online");
        assert_ne!(a, b, "不同账号应派生不同熵");
    }

    #[test]
    fn entropy_is_deterministic() {
        let a = derive_entropy("Offline");
        let b = derive_entropy("Offline");
        assert_eq!(a, b, "同一账号应派生相同熵（否则无法解密）");
    }

    #[test]
    fn entropy_has_version_prefix() {
        let e = derive_entropy("X");
        assert!(
            e.starts_with(b"jlc-dpapi-entropy-v1:"),
            "熵应含版本前缀（便于将来迁移）"
        );
    }

    /* ── ★ SecretBytes 清零 ── */

    #[test]
    fn secret_bytes_debug_hides_content() {
        let s = SecretBytes::new(b"SuperSecret123".to_vec());
        let dbg = format!("{s:?}");
        assert!(
            !dbg.contains("SuperSecret123"),
            "★ Debug 输出绝不能包含密码，实际: {dbg}"
        );
        // 「SuperSecret123」实测是 14 字节（我最初误数成 12）
        assert!(dbg.contains("14"), "应显示长度 14，实际: {dbg}");
        assert!(dbg.contains("字节"), "应说明单位，实际: {dbg}");
    }

    #[test]
    fn secret_bytes_accessors() {
        let s = SecretBytes::new(b"abc".to_vec());
        assert_eq!(s.as_bytes(), b"abc");
        assert_eq!(s.len(), 3);
        assert!(!s.is_empty());
        assert_eq!(s.to_string_lossy(), "abc");
    }

    #[test]
    fn empty_input_roundtrip() {
        /*
         * 〔为什么测空输入〕
         * DPAPI 对空数据的行为需确认 —— 若 panic 就是 bug。
         */
        let blob = protect(b"", DpapiScope::Machine, None);
        match blob {
            Ok(b) => {
                let back = unprotect(b.as_bytes(), DpapiScope::Machine, None).expect("解密应成功");
                assert_eq!(back.as_bytes(), b"", "空输入应还原为空");
            }
            Err(_) => {
                /* DPAPI 拒绝空输入也是一种合理行为 —— 不算失败 */
            }
        }
    }

    #[test]
    fn invalid_blob_returns_err_not_panic() {
        let r = unprotect(b"not a valid dpapi blob", DpapiScope::Machine, None);
        assert!(r.is_err(), "★ 非法 blob 应返回 Err（不能 panic）");
    }

    #[test]
    fn protect_flags_include_ui_forbidden() {
        /*
         * 钉住「必须带 UI_FORBIDDEN」。
         * 若有人去掉它 → 在无 UI 上下文里 DPAPI 会挂起。
         */
        assert_ne!(
            DpapiScope::Machine.flags() & CRYPTPROTECT_UI_FORBIDDEN,
            0,
            "★ 机器级必须带 UI_FORBIDDEN"
        );
        assert_ne!(
            DpapiScope::User.flags() & CRYPTPROTECT_UI_FORBIDDEN,
            0,
            "★ 用户级必须带 UI_FORBIDDEN"
        );
    }

    #[test]
    fn machine_scope_has_local_machine_flag() {
        assert_ne!(
            DpapiScope::Machine.flags() & CRYPTPROTECT_LOCAL_MACHINE,
            0,
            "机器级必须带 LOCAL_MACHINE"
        );
    }

    #[test]
    fn user_scope_lacks_local_machine_flag() {
        assert_eq!(
            DpapiScope::User.flags() & CRYPTPROTECT_LOCAL_MACHINE,
            0,
            "★ 用户级必须**不**带 LOCAL_MACHINE（否则等于机器级）"
        );
    }

    /* ── ProtectedBlob ── */

    #[test]
    fn protected_blob_accessors() {
        let b = ProtectedBlob::from_bytes(vec![1, 2, 3]);
        assert_eq!(b.as_bytes(), &[1, 2, 3]);
        assert_eq!(b.len(), 3);
        assert!(!b.is_empty());
        assert_eq!(b.into_bytes(), vec![1, 2, 3]);
    }

    /* ── MachineGuid ── */

    #[test]
    fn machine_guid_readable_or_absent() {
        /*
         * 〔为什么不能硬断言"能读到"〕
         * 某些受限环境可能读不到 HKLM。
         * → 若能读到，验证格式；读不到则跳过（derive_entropy 会退化）。
         */
        match read_machine_guid() {
            Some(g) => {
                assert!(!g.is_empty(), "MachineGuid 不该为空");
                /* 典型格式：8-4-4-4-12 hex，用 '-' 分隔 */
                assert!(
                    g.chars().all(|c| c.is_ascii_hexdigit() || c == '-'),
                    "MachineGuid 应只含 hex 与 '-'，实际 {g}"
                );
            }
            None => {
                eprintln!("跳过：读不到 MachineGuid（derive_entropy 会退化为只用账号名）");
            }
        }
    }
}
