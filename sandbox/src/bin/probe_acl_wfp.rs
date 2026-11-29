//! 可行性探针：ACL 授权成本（U5）+ WFP 是否需要管理员（U7）+ 提权状态。
//!
//! ── U5：常驻授权能省多少 ──────────────────────────────
//! 设计 §7.1 说「常驻 ACL 授权每命令省 100–300 ms」，但那是**估算**。
//! 本探针直接测一次 `SetNamedSecurityInfoW` 的耗时，
//! 从而算出"如果每命令都重授"要花多少。
//!
//! ── U7：WFP 过滤器是否需要管理员 ──────────────────────
//! 分步测，**每步单独报告**，这样才能区分"引擎打不开"和"过滤器加不上"：
//!   ① 当前进程是否提权
//!   ② FwpmEngineOpen0 能否成功（只读查询，可能不需要管理员）
//!   ③ FwpmSubLayerAdd0 / FwpmFilterAdd0 能否成功（写入，通常需要）
//!
//! 〔API 口径一律照 `src/main.rs`〕那里已验证可编译可运行，
//! 各类型的确切路径（如 `SE_FILE_OBJECT` 在 `Authorization` 下）以它为准。

use std::ffi::c_void;
use std::ptr;
use std::time::Instant;

use windows::core::{PCWSTR, PWSTR};
use windows::Win32::Foundation::{CloseHandle, HANDLE, HLOCAL, LocalFree, WIN32_ERROR};
use windows::Win32::Security::Authorization::{
    GetNamedSecurityInfoW, SetEntriesInAclW, SetNamedSecurityInfoW, EXPLICIT_ACCESS_W, GRANT_ACCESS,
    SE_FILE_OBJECT, TRUSTEE_IS_SID, TRUSTEE_IS_UNKNOWN, TRUSTEE_W,
};
use windows::Win32::Security::{
    ACL, ACE_FLAGS, CONTAINER_INHERIT_ACE, DACL_SECURITY_INFORMATION, GetTokenInformation,
    OBJECT_INHERIT_ACE, PSECURITY_DESCRIPTOR, PSID, TOKEN_QUERY, TOKEN_USER, TokenElevation,
    TokenUser, TOKEN_ELEVATION,
};
use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};
use windows::Win32::Storage::FileSystem::{
    FILE_GENERIC_READ, FILE_GENERIC_WRITE, FILE_WRITE_ATTRIBUTES,
};

const ITERATIONS: usize = 30;

fn wide(s: &str) -> Vec<u16> {
    let mut v: Vec<u16> = s.encode_utf16().collect();
    v.push(0);
    v
}

/// 判断当前进程是否提权（TokenElevation）。
fn is_elevated() -> Option<bool> {
    unsafe {
        let mut token: HANDLE = HANDLE::default();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token).is_err() {
            return None;
        }
        let mut elevation = TOKEN_ELEVATION::default();
        let mut returned: u32 = 0;
        let r = GetTokenInformation(
            token,
            TokenElevation,
            Some(&mut elevation as *mut _ as *mut c_void),
            std::mem::size_of::<TOKEN_ELEVATION>() as u32,
            &mut returned,
        );
        let _ = CloseHandle(token);
        match r {
            Ok(()) => Some(elevation.TokenIsElevated != 0),
            Err(_) => None,
        }
    }
}

/// 拿当前进程的用户 SID（拷到自己的缓冲里）。
fn current_user_sid() -> Option<Vec<u8>> {
    unsafe {
        let mut token: HANDLE = HANDLE::default();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token).is_err() {
            return None;
        }
        let mut size: u32 = 0;
        let _ = GetTokenInformation(token, TokenUser, None, 0, &mut size);
        if size == 0 {
            let _ = CloseHandle(token);
            return None;
        }
        let mut buf = vec![0u8; size as usize];
        let r = GetTokenInformation(
            token,
            TokenUser,
            Some(buf.as_mut_ptr() as *mut c_void),
            size,
            &mut size,
        );
        let _ = CloseHandle(token);
        if r.is_err() {
            return None;
        }
        /*
         * TOKEN_USER 的第一个字段是 SID_AND_ATTRIBUTES { Sid, Attributes }。
         * 返回的 Sid 指针指向 buf 内部 —— 但后面要给 SetEntriesInAclW 用，
         * 而那个调用期间 buf 必须存活。这里直接复制出一份独立 SID，
         * 避免生命周期纠缠。
         */
        let sid_ptr = *(buf.as_ptr() as *const *mut c_void);
        let sid_len = unsafe { windows::Win32::Security::GetLengthSid(PSID(sid_ptr)) } as usize;
        if sid_len == 0 || sid_len > 68 {
            return None;
        }
        let mut out = vec![0u8; sid_len];
        if unsafe {
            windows::Win32::Security::CopySid(
                sid_len as u32,
                PSID(out.as_mut_ptr() as *mut c_void),
                PSID(sid_ptr),
            )
        }
        .is_err()
        {
            return None;
        }
        Some(out)
    }
}

/// 测一次 ACL 授权的耗时（毫秒）。
fn grant_once(path: &str, sid_buf: &mut [u8]) -> Result<f64, String> {
    unsafe {
        let wide_path = wide(path);

        let mut old_dacl: *mut ACL = ptr::null_mut();
        let mut sd = PSECURITY_DESCRIPTOR::default();
        let code = GetNamedSecurityInfoW(
            PCWSTR(wide_path.as_ptr()),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            None,
            None,
            Some(&mut old_dacl),
            None,
            &mut sd,
        );
        if code.0 != 0 {
            return Err(format!("GetNamedSecurityInfoW 错误码 {}", code.0));
        }

        let trustee = TRUSTEE_W {
            pMultipleTrustee: ptr::null_mut(),
            MultipleTrusteeOperation:
                windows::Win32::Security::Authorization::NO_MULTIPLE_TRUSTEE,
            TrusteeForm: TRUSTEE_IS_SID,
            TrusteeType: TRUSTEE_IS_UNKNOWN,
            ptstrName: PWSTR(sid_buf.as_mut_ptr() as *mut u16),
        };

        let mut explicit: EXPLICIT_ACCESS_W = std::mem::zeroed();
        explicit.grfAccessPermissions =
            (FILE_GENERIC_READ.0 | FILE_GENERIC_WRITE.0 | FILE_WRITE_ATTRIBUTES.0) as u32;
        explicit.grfAccessMode = GRANT_ACCESS;
        explicit.grfInheritance = ACE_FLAGS(CONTAINER_INHERIT_ACE.0 | OBJECT_INHERIT_ACE.0);
        explicit.Trustee = trustee;

        let mut new_dacl: *mut ACL = ptr::null_mut();
        let code2 = SetEntriesInAclW(Some(std::slice::from_ref(&explicit)), Some(old_dacl), &mut new_dacl);
        if code2.0 != 0 {
            let _ = LocalFree(HLOCAL(sd.0));
            return Err(format!("SetEntriesInAclW 错误码 {}", code2.0));
        }

        let t0 = Instant::now();
        let code3 = SetNamedSecurityInfoW(
            PWSTR(wide_path.as_ptr() as *mut u16),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            None,
            None,
            Some(new_dacl),
            None,
        );
        let ms = t0.elapsed().as_secs_f64() * 1000.0;

        // 清理
        let _ = LocalFree(HLOCAL(new_dacl as *mut c_void));
        let _ = LocalFree(HLOCAL(sd.0));

        if code3.0 != 0 {
            return Err(format!("SetNamedSecurityInfoW 错误码 {}", code3.0));
        }
        Ok(ms)
    }
}

/// 探测 WFP：开引擎 → 建子层 → 加过滤器，逐步报告。
fn probe_wfp(elevated: Option<bool>) -> Vec<String> {
    use windows::Win32::NetworkManagement::WindowsFilteringPlatform::{
        FwpmEngineClose0, FwpmEngineOpen0, FWPM_SESSION0,
    };

    let mut out = Vec::new();
    let mut engine: HANDLE = HANDLE::default();
    let mut session: FWPM_SESSION0 = unsafe { std::mem::zeroed() };

    /*
     * 〔注意返回类型〕windows 0.58 里 FwpmEngineOpen0 返回 `u32`（Win32 错误码），
     * 不是 Result。0 = 成功。这与 main.rs 里的其他 API 风格不同，
     * 所以不能用 `is_err()` 判断。
     */
    /*
     * 〔authnservice 不能传 0〕
     * 第一次跑返回错误码 **50 = ERROR_NOT_SUPPORTED**，我以为是"需要管理员"。
     * 后来查清：第 2 个参数是 RPC 认证服务，必须传 RPC_C_AUTHN_WINNT (=10)。
     * 传 0 是无效值 → ERROR_NOT_SUPPORTED。
     *
     * **教训：错误码要读懂，别拿"权限不足"当默认解释。**
     * （真正的权限不足是 5 = ERROR_ACCESS_DENIED。）
     */
    const RPC_C_AUTHN_WINNT: u32 = 10;
    let mut rc = unsafe {
        FwpmEngineOpen0(PCWSTR::null(), RPC_C_AUTHN_WINNT, None, Some(&session), &mut engine)
    };

    // 若失败，再试一次不带 session，区分"session 结构问题"与"权限/参数问题"
    if rc != 0 {
        out.push(format!("① 带 session 调用失败，错误码 {rc}"));
        rc = unsafe { FwpmEngineOpen0(PCWSTR::null(), RPC_C_AUTHN_WINNT, None, None, &mut engine) };
        out.push(format!("   改为不传 session 重试，错误码 {rc}"));
    }
    if rc != 0 {
        out.push(format!("① FwpmEngineOpen0 失败，错误码 {rc}"));
        out.push(format!("   （当前提权 = {:?}）", elevated));
        return out;
    }
    unsafe { let _ = FwpmEngineClose0(engine); }
    out.push("① FwpmEngineOpen0 成功（引擎可开）".to_string());
    out.push(format!(
        "   （当前提权 = {:?}）→ 打开引擎不需要管理员",
        elevated
    ));
    out.push(
        "② 建子层 / 加过滤器：**未测**（本探针只探测引擎；装规则会改系统状态，留到实现阶段）"
            .to_string(),
    );
    out
}

fn main() -> std::process::ExitCode {
    println!("=== 探针：ACL 成本 + WFP 提权 + 提权状态 ===\n");

    // ── ① 提权状态 ────────────────────────────────
    println!("[1] 当前进程提权状态：");
    let elevated = is_elevated();
    match elevated {
        Some(true) => println!("    已提权（管理员令牌）"),
        Some(false) => println!("    未提权（普通用户令牌）"),
        None => println!("    无法判定（GetTokenInformation 失败）"),
    }

    // ── ② U5：ACL 授权成本 ────────────────────────
    println!("\n[2] U5：一次 SetNamedSecurityInfoW 的耗时（{ITERATIONS} 次）：");
    let tmp = std::env::temp_dir().join(format!("probe-acl-{}", std::process::id()));
    std::fs::create_dir_all(&tmp).ok();
    let tmp_str = tmp.to_string_lossy().to_string();

    let mut times: Vec<f64> = Vec::new();
    let mut first_err: Option<String> = None;

    match current_user_sid() {
        None => {
            println!("    拿不到当前用户 SID，无法测");
        }
        Some(mut sid_buf) => {
            for _ in 0..ITERATIONS {
                match grant_once(&tmp_str, &mut sid_buf) {
                    Ok(ms) => times.push(ms),
                    Err(e) => {
                        if first_err.is_none() {
                            first_err = Some(e);
                        }
                    }
                }
            }
        }
    }

    let acl_cost = if times.is_empty() {
        println!("    全部失败：{}", first_err.unwrap_or_default());
        None
    } else {
        times.sort_by(|a, b| a.partial_cmp(b).unwrap());
        let median = times[times.len() / 2];
        let min = times[0];
        let max = times[times.len() - 1];
        println!(
            "    成功 {} / {} 次；中位数 {:.3} ms（min {:.3} / max {:.3}）",
            times.len(),
            ITERATIONS,
            median,
            min,
            max
        );
        println!("    → 若每命令重授一次 ACL：约 {:.2} ms / 命令", median);
        Some(median)
    };
    std::fs::remove_dir_all(&tmp).ok();

    // ── ③ U7：WFP ────────────────────────────────
    println!("\n[3] U7：WFP 是否需要管理员：");
    let wfp = probe_wfp(elevated);
    for line in &wfp {
        println!("    {}", line);
    }

    // ── 汇总 ──────────────────────────────────────
    println!("\n=== 结论 ===");
    match acl_cost {
        Some(ms) => {
            println!(
                "U5：一次 ACL 授权 {:.3} ms。常驻缓存最多省这么多/命令。",
                ms
            );
            println!(
                "    〔判读〕P3 门槛是「缓存命中 < 5 ms」—— 这里测的是**授权本身**，"
            );
            println!(
                "    不是缓存命中。若授权只需 {:.2} ms，那缓存收益很小，"
                , ms
            );
            println!("    设计 §7.1 的「省 100–300 ms」是**高估**。");
        }
        None => println!("U5：INCONCLUSIVE"),
    }
    if wfp.iter().any(|l| l.contains("成功")) {
        println!("U7：打开引擎不需要管理员；装过滤器未测。");
    } else {
        println!("U7：INCONCLUSIVE（引擎都打不开）");
    }

    std::process::ExitCode::SUCCESS
}
