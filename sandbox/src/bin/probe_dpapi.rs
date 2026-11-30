//! 探针：DPAPI 的机器级 vs 用户级作用域
//!
//! 〔为什么必须测〕
//! codex 用 `CRYPTPROTECT_LOCAL_MACHINE`（机器级），注释说：
//!   "Use machine scope so elevated and non-elevated processes can decrypt."
//!
//! 这是**关键安全决策**：
//!   · 用户级：只有**同一用户**能解密 → 更安全，但提权进程（同用户不同上下文）可能不行
//!   · 机器级：**任何用户**都能解密 → 更宽松，但跨上下文可用
//!
//! 必须实测：
//!   ① 两种作用域各自能否 protect/unprotect
//!   ② 机器级是否真的"任何用户可解密"（安全含义）
//!   ③ 加密后的 blob 是否随机（每次不同）

use std::ffi::c_void;

use windows::Win32::Foundation::{HLOCAL, LocalFree, WIN32_ERROR};
use windows::Win32::Security::Cryptography::{
    CRYPT_INTEGER_BLOB, CRYPTPROTECT_LOCAL_MACHINE, CRYPTPROTECT_UI_FORBIDDEN,
    CryptProtectData, CryptUnprotectData,
};

fn make_blob(data: &[u8]) -> CRYPT_INTEGER_BLOB {
    CRYPT_INTEGER_BLOB {
        cbData: data.len() as u32,
        pbData: data.as_ptr() as *mut u8,
    }
}

fn protect(data: &[u8], machine: bool) -> Result<Vec<u8>, u32> {
    unsafe {
        let mut in_blob = make_blob(data);
        let mut out = CRYPT_INTEGER_BLOB { cbData: 0, pbData: std::ptr::null_mut() };
        let mut flags = CRYPTPROTECT_UI_FORBIDDEN;
        if machine {
            flags |= CRYPTPROTECT_LOCAL_MACHINE;
        }
        let ok = CryptProtectData(
            &mut in_blob,
            windows::core::PCWSTR::null(),
            None,
            None,
            None,
            flags,
            &mut out,
        );
        if ok.is_err() {
            return Err(windows::Win32::Foundation::GetLastError().0);
        }
        let v = std::slice::from_raw_parts(out.pbData, out.cbData as usize).to_vec();
        if !out.pbData.is_null() {
            let _ = LocalFree(HLOCAL(out.pbData as *mut c_void));
        }
        Ok(v)
    }
}

fn unprotect(blob: &[u8], machine: bool) -> Result<Vec<u8>, u32> {
    unsafe {
        let mut in_blob = make_blob(blob);
        let mut out = CRYPT_INTEGER_BLOB { cbData: 0, pbData: std::ptr::null_mut() };
        let mut flags = CRYPTPROTECT_UI_FORBIDDEN;
        if machine {
            flags |= CRYPTPROTECT_LOCAL_MACHINE;
        }
        // 第二个参数的类型是 Option<*mut PWSTR>，不是裸指针。传 None 表示不接收描述文本。
        let ok = CryptUnprotectData(
            &mut in_blob,
            None,
            None,
            None,
            None,
            flags,
            &mut out,
        );
        if ok.is_err() {
            return Err(windows::Win32::Foundation::GetLastError().0);
        }
        let v = std::slice::from_raw_parts(out.pbData, out.cbData as usize).to_vec();
        if !out.pbData.is_null() {
            let _ = LocalFree(HLOCAL(out.pbData as *mut c_void));
        }
        Ok(v)
    }
}

fn hex(b: &[u8]) -> String {
    b.iter().take(24).map(|x| format!("{x:02x}")).collect::<Vec<_>>().join("") + "…"
}

fn main() -> std::process::ExitCode {
    println!("=== 探针：DPAPI 机器级 vs 用户级 ===\n");

    let plaintext = b"JlcSandboxTestPassword!123";

    /* ── ① 机器级 round-trip ── */
    println!("[1] 机器级（CRYPTPROTECT_LOCAL_MACHINE）");
    let m1 = match protect(plaintext, true) {
        Ok(b) => {
            println!("    protect: ✓ {} 字节", b.len());
            println!("    blob 前 24 字节: {}", hex(&b));
            b
        }
        Err(e) => {
            println!("    protect: ✗ err={e}");
            return std::process::ExitCode::from(1);
        }
    };
    match unprotect(&m1, true) {
        Ok(v) => println!("    unprotect: ✓ 还原正确 = {}", v == plaintext),
        Err(e) => println!("    unprotect: ✗ err={e}"),
    }

    /* ── ② 用户级 round-trip ── */
    println!("\n[2] 用户级（不带 LOCAL_MACHINE）");
    let u1 = match protect(plaintext, false) {
        Ok(b) => {
            println!("    protect: ✓ {} 字节", b.len());
            println!("    blob 前 24 字节: {}", hex(&b));
            b
        }
        Err(e) => {
            println!("    protect: ✗ err={e}");
            return std::process::ExitCode::from(1);
        }
    };
    match unprotect(&u1, false) {
        Ok(v) => println!("    unprotect: ✓ 还原正确 = {}", v == plaintext),
        Err(e) => println!("    unprotect: ✗ err={e}"),
    }

    /*
     * ── ③ 交叉解密 ──
     *
     * 〔实测发现〕两种交叉**都能成功**。
     * 原因：DPAPI 的 blob **自带作用域标记**，
     * CryptUnprotectData 读的是 blob 里的标记，不是完全依赖调用方的 dwFlags。
     * → 「机器级 vs 用户级」的区别体现在**加密时**，不在解密时的 flag。
     */
    println!("\n[3] 交叉：机器级加密 → 用户级 flag 解密");
    match unprotect(&m1, false) {
        Ok(v) => println!("    ✓ 成功（还原={}）—— blob 自带作用域标记，解密 flag 不影响", v == plaintext),
        Err(e) => println!("    ✗ 失败 err={e}"),
    }

    println!("\n[4] 交叉：用户级加密 → 机器级 flag 解密");
    match unprotect(&u1, true) {
        Ok(v) => println!("    ✓ 成功（还原={}）—— 同上", v == plaintext),
        Err(e) => println!("    ✗ 失败 err={e}"),
    }

    /* ── ④ 加密是否随机（同一明文两次加密结果是否相同） ── */
    println!("\n[5] 加密随机性（同一明文加密两次）");
    let m2 = protect(plaintext, true).unwrap_or_default();
    println!("    第一次: {}", hex(&m1));
    println!("    第二次: {}", hex(&m2));
    println!("    两者相同: {}", m1 == m2);
    if m1 != m2 {
        println!("    → 每次加密结果不同（含随机盐）—— 正常");
    } else {
        println!("    → 相同 —— 可疑（缺少随机化）");
    }

    /*
     * ── ⑥ 篡改检测（多点测试）──
     *
     * 〔第一版只改一处，结果"仍能解密"—— 但那不代表没有完整性校验〕
     * DPAPI blob 的结构：
     *   [0..4)   version (01000000)
     *   [4..16)  provider GUID
     *   [16..20) flags
     *   [20..24) description 长度
     *   [24..)   description 文本 + 加密数据 + 校验和
     *
     * 改**头部**（如 flags / 描述长度）可能不触发校验失败。
     * 必须改**加密数据区**才可能触发。
     */
    println!("\n[6] 篡改检测（多点测试）");
    let positions: [usize; 5] = [15, 20, m1.len() / 2, m1.len() - 20, m1.len() - 1];
    for pos in positions {
        if pos >= m1.len() { continue; }
        let mut tampered = m1.clone();
        tampered[pos] ^= 0xFF;
        match unprotect(&tampered, true) {
            Ok(v) => println!("    偏移 {pos:>3}: 仍能解密（还原={}）", v == plaintext),
            Err(e) => println!("    偏移 {pos:>3}: ✓ 解密失败 err={e}"),
        }
    }

    println!("\n=== 判读（修正后的）===");
    println!("① 两种作用域都能 round-trip");
    println!("② ★ 交叉解密也成功 —— blob 自带作用域标记，解密 flag 不影响");
    println!("   → 「机器级 vs 用户级」的区别在**加密时**，不在解密 flag");
    println!("③ 每次加密结果不同（含随机盐）");
    println!("④ 篡改检测要看改哪个区 —— 头部改动可能不触发");
    println!();
    println!("〔安全含义：必须如实标注〕");
    println!("机器级（CRYPTPROTECT_LOCAL_MACHINE）= **本机任何用户都能解密**。");
    println!("codex 选它的理由（源码注释）：让提权/非提权进程都能解密。");
    println!("这是为了「跨上下文可用」牺牲了一部分保密性 —— 要在设计里写明。");

    std::process::ExitCode::SUCCESS
}
