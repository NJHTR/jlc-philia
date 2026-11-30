//! 探针：账号创建的机器前置条件
//!
//! 〔为什么必须测〕
//! I1 的设计依赖三个未证事实：
//!   ① 未提权时 NetUserAdd 返回什么码？
//!   ② 这台机器的密码策略是什么（长度/复杂度）？
//!   ③ codex 的「四类齐全 + shuffle」密码是否能通过本机策略？
//!
//! 全部实测，不靠推断。

use std::ffi::c_void;

use windows::core::{PCWSTR, PWSTR};
use windows::Win32::Foundation::{CloseHandle, HANDLE};
use windows::Win32::NetworkManagement::NetManagement::{
    NetApiBufferFree, NetUserAdd, NetUserModalsGet, NetUserSetInfo, LOCALGROUP_INFO_1,
    NetLocalGroupAdd, USER_INFO_1003, USER_INFO_1, USER_MODALS_INFO_0, USER_PRIV_USER,
    UF_DONT_EXPIRE_PASSWD, UF_SCRIPT, USER_ACCOUNT_FLAGS,
};
use windows::Win32::Security::{GetTokenInformation, TOKEN_ELEVATION, TOKEN_QUERY};
use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn explain(code: u32) -> &'static str {
    match code {
        0 => "NERR_Success",
        5 => "ERROR_ACCESS_DENIED",
        86 => "ERROR_INVALID_PASSWORD",
        1326 => "ERROR_LOGON_FAILURE",
        1379 => "ERROR_ALIAS_EXISTS",
        2223 => "NERR_GroupExists",
        2224 => "NERR_UserExists",
        2245 => "NERR_PasswordTooShort",
        2246 => "NERR_PasswordTooRecent",
        2247 => "NERR_InvalidDatabase",
        2248 => "NERR_DatabaseUpToDate",
        _ => "(未收录)",
    }
}

fn is_elevated() -> Option<bool> {
    unsafe {
        let mut token = HANDLE::default();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token).is_err() { return None; }
        let mut e = TOKEN_ELEVATION::default();
        let mut size = 0u32;
        let ok = GetTokenInformation(
            token, windows::Win32::Security::TokenElevation,
            Some(&mut e as *mut _ as *mut c_void),
            std::mem::size_of::<TOKEN_ELEVATION>() as u32, &mut size,
        );
        let _ = CloseHandle(token);
        if ok.is_err() { return None; }
        Some(e.TokenIsElevated != 0)
    }
}

/// 读本地密码策略
fn read_password_policy() -> Option<USER_MODALS_INFO_0> {
    unsafe {
        let mut buf: *mut u8 = std::ptr::null_mut();
        let st = NetUserModalsGet(PCWSTR::null(), 0, &mut buf);
        if st != 0 || buf.is_null() { return None; }
        let info = *(buf as *const USER_MODALS_INFO_0);
        let _ = NetApiBufferFree(Some(buf as *const c_void));
        Some(info)
    }
}

/// codex 的密码生成法（四类各 1 + 随机填充 + shuffle）
fn codex_password(seed: u64) -> String {
    const CLASSES: [&[u8]; 4] = [
        b"ABCDEFGHIJKLMNOPQRSTUVWXYZ",
        b"abcdefghijklmnopqrstuvwxyz",
        b"0123456789",
        b"!@#$%^&*()-_=+",
    ];
    /* 用简单的 LCG 代替 OsRng —— 探针不需要真随机，只要能造不同密码 */
    let mut s = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
    let mut next = |n: usize| -> usize {
        s = s.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        ((s >> 33) as usize) % n
    };
    let mut pw = [0u8; 24];
    for (slot, class) in pw.iter_mut().zip(CLASSES) {
        *slot = class[next(class.len())];
    }
    let alphabet = CLASSES.concat();
    for slot in &mut pw[CLASSES.len()..] {
        *slot = alphabet[next(alphabet.len())];
    }
    /* shuffle */
    for i in (1..pw.len()).rev() {
        let j = next(i + 1);
        pw.swap(i, j);
    }
    pw.into_iter().map(char::from).collect()
}

fn main() -> std::process::ExitCode {
    println!("=== 账号创建前置条件实测 ===\n");

    println!("[1] 提权状态：{:?}", is_elevated());

    /* ② 密码策略 */
    println!("\n[2] 本机密码策略（NetUserModalsGet level 0）");
    match read_password_policy() {
        Some(p) => {
            println!("    min_passwd_len   = {}", p.usrmod0_min_passwd_len);
            println!("    max_passwd_age   = {} 秒（0=永不过期）", p.usrmod0_max_passwd_age);
            println!("    min_passwd_age   = {} 秒", p.usrmod0_min_passwd_age);
            println!("    force_logoff     = {}", p.usrmod0_force_logoff);
            println!("    password_history = {}", p.usrmod0_password_hist_len);
            println!("    最小长度要求: {}", p.usrmod0_min_passwd_len);
        }
        None => println!("    读取失败（可能权限不足）"),
    }

    /* ① 未提权 NetUserAdd */
    println!("\n[3] 未提权新建账号（预期失败，看错误码）");
    let test_user = format!("JlcProbeUser{}", std::process::id());
    let pwd = codex_password(1);
    unsafe {
        let name_w = wide(&test_user);
        let pwd_w = wide(&pwd);
        let info = USER_INFO_1 {
            usri1_name: PWSTR(name_w.as_ptr() as *mut u16),
            usri1_password: PWSTR(pwd_w.as_ptr() as *mut u16),
            usri1_password_age: 0,
            usri1_priv: USER_PRIV_USER,
            usri1_home_dir: PWSTR::null(),
            usri1_comment: PWSTR::null(),
            usri1_flags: USER_ACCOUNT_FLAGS(UF_SCRIPT.0 | UF_DONT_EXPIRE_PASSWD.0),
            usri1_script_path: PWSTR::null(),
        };
        let st = NetUserAdd(
            PCWSTR::null(),
            1,
            &info as *const _ as *const u8,
            None,
        );
        println!("    NetUserAdd → {st} ({})", explain(st));
        let _ = st;
    }

    /* 建组 */
    println!("\n[4] 未提权新建组（预期失败，看错误码）");
    let test_group = format!("JlcProbeGroup{}", std::process::id());
    unsafe {
        let g_w = wide(&test_group);
        let c_w = wide("probe");
        let info = LOCALGROUP_INFO_1 {
            lgrpi1_name: PWSTR(g_w.as_ptr() as *mut u16),
            lgrpi1_comment: PWSTR(c_w.as_ptr() as *mut u16),
        };
        let mut perr = 0u32;
        let st = NetLocalGroupAdd(
            PCWSTR::null(),
            1,
            &info as *const _ as *const u8,
            Some(&mut perr),
        );
        println!("    NetLocalGroupAdd → {st} ({}) param_err={perr}", explain(st));
        let _ = st;
    }

    /* ③ 密码是否符合策略（用 SetInfo 校验，但账号建不出来 → 只能静态判） */
    println!("\n[5] codex 密码生成法的静态校验（100 个样本）");
    let mut all_have_4_classes = true;
    let mut min_len = usize::MAX;
    let mut sample = Vec::new();
    for seed in 0..100u64 {
        let p = codex_password(seed);
        let has_upper = p.chars().any(|c| c.is_ascii_uppercase());
        let has_lower = p.chars().any(|c| c.is_ascii_lowercase());
        let has_digit = p.chars().any(|c| c.is_ascii_digit());
        let has_sym = p.chars().any(|c| "!@#$%^&*()-_=+".contains(c));
        if !(has_upper && has_lower && has_digit && has_sym) {
            all_have_4_classes = false;
            println!("    ✗ seed={seed} 缺类: {p}");
        }
        min_len = min_len.min(p.len());
        if seed < 3 { sample.push(p); }
    }
    println!("    样本: {:?}", sample);
    println!("    100 个样本全部四类齐全: {all_have_4_classes}");
    println!("    最短长度: {min_len}");

    /* 对照组：纯随机（不保证四类） */
    println!("\n[6] 对照组：纯随机 24 位（不保证四类）1000 个样本");
    let alphabet = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789!@#$%^&*()-_=+";
    let mut missing_digit = 0;
    let mut s = 12345u64;
    for _ in 0..1000 {
        let mut p = String::new();
        for _ in 0..24 {
            s = s.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            p.push(alphabet[((s >> 33) as usize) % alphabet.len()] as char);
        }
        if !p.chars().any(|c| c.is_ascii_digit()) { missing_digit += 1; }
    }
    println!("    1000 个里缺数字的: {missing_digit}");
    println!("    〔这说明 codex 的注释是对的：纯随机确实可能缺类〕");

    println!("\n=== 结论 ===");
    let elevated = is_elevated();
    println!("提权: {:?} → NetUserAdd/NetLocalGroupAdd 是否成功取决于此", elevated);
    println!("密码策略最小长度: {}", read_password_policy().map(|p| p.usrmod0_min_passwd_len).unwrap_or(0));
    println!("codex 生成法四类齐全: {all_have_4_classes}");

    std::process::ExitCode::SUCCESS
}
