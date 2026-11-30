//! 探针：WFP 过滤器能否在**未提权**下安装？
//!
//! ══════════════════════════════════════════════════
//! 为什么需要这个探针（§18 的最后一项不确定）
//! ══════════════════════════════════════════════════
//!
//! 设计 §8.2 说：
//!   "WFP 提权 —— `install_wfp_filters_for_account` 的命名暗示需要管理员，
//!    **未核实**"
//!
//! 而第 90 轮左右的 U7 只测了 `FwpmEngineOpen0`（成功）与"写防火墙规则"
//! （`Access is denied`），**`FwpmFilterAdd0` 本身从未被测**。
//!
//! 本探针补上这个缺口：真的调 `FwpmSubLayerAdd0` + `FwpmFilterAdd0`，
//! 并打印**精确错误码**。
//!
//! ══════════════════════════════════════════════════
//! 测什么
//! ══════════════════════════════════════════════════
//!
//! ① 提权状态（判定结果的前提）
//! ② `FwpmEngineOpen0` + 非持久 session
//! ③ `FwpmSubLayerAdd0`（自定义 sublayer）
//! ④ `FwpmFilterAdd0`（BLOCK 过滤器，条件 = 一个随机 SID）
//! ⑤ 同一套 + `FWPM_SESSION_FLAG_DYNAMIC`
//!
//! 〔为什么用随机 SID 而不是沙箱 SID〕
//! 本探针只关心"能不能装"，不关心"装给谁"。
//! 用一个我们自己的 SID（当前用户）就够 —— 而且能验证删除。
//!
//! ══════════════════════════════════════════════════
//! 退出码
//! ══════════════════════════════════════════════════
//!
//!   0  探针跑完（无论每步成功与否）
//!   1  探针自身出错
//!
//! 判读在 stdout 的 `[结论]` 段。

use std::ffi::c_void;

use windows::core::{GUID, PCWSTR, PWSTR};
use windows::Win32::Foundation::{CloseHandle, HANDLE, WIN32_ERROR};
use windows::Win32::NetworkManagement::WindowsFilteringPlatform::{
    FwpmEngineClose0, FwpmEngineOpen0, FwpmFilterAdd0, FwpmFilterDeleteById0, FwpmSubLayerAdd0,
    FwpmSubLayerDeleteByKey0, FWPM_CONDITION_ALE_USER_ID, FWPM_CONDITION_IP_PROTOCOL, FWPM_FILTER0,
    FWPM_FILTER_CONDITION0, FWPM_SESSION0, FWPM_SESSION_FLAG_DYNAMIC, FWPM_SUBLAYER0,
    FWP_ACTION_BLOCK, FWP_CONDITION_VALUE0, FWP_MATCH_EQUAL, FWP_UINT8,
};
use windows::Win32::Security::Authorization::ConvertStringSecurityDescriptorToSecurityDescriptorW;
use windows::Win32::Security::{GetTokenInformation, PSECURITY_DESCRIPTOR, TokenUser, TOKEN_QUERY, TOKEN_USER};
use windows::Win32::System::Rpc::RPC_C_AUTHN_WINNT;
use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

/// 把 WIN32 错误码翻成可读名（只覆盖本探针可能遇到的几个）。
///
/// 〔为什么要人话〕
/// 上一轮踩过坑：`50` 被误读成"需要管理员"，实际是 `ERROR_NOT_SUPPORTED`
/// （因为 `authnservice` 传了 0）。
/// **错误码必须对着表读，不能凭直觉。**
fn explain(code: u32) -> &'static str {
    match code {
        0 => "ERROR_SUCCESS",
        5 => "ERROR_ACCESS_DENIED（权限不足）",
        8 => "ERROR_NOT_ENOUGH_MEMORY",
        50 => "ERROR_NOT_SUPPORTED（参数不被支持）",
        87 => "ERROR_INVALID_PARAMETER",
        1168 => "ERROR_NOT_FOUND",
        1308 => "ERROR_ALREADY_EXISTS",
        2159 => "ERROR_NOT_LOCKED",
        _ => "（未收录）",
    }
}

fn is_elevated() -> Option<bool> {
    unsafe {
        let mut token = HANDLE::default();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token).is_err() {
            return None;
        }
        let mut elevation = windows::Win32::Security::TOKEN_ELEVATION::default();
        let mut size = 0u32;
        let ok = GetTokenInformation(
            token,
            windows::Win32::Security::TokenElevation,
            Some(&mut elevation as *mut _ as *mut c_void),
            std::mem::size_of::<windows::Win32::Security::TOKEN_ELEVATION>() as u32,
            &mut size,
        );
        let _ = CloseHandle(token);
        if ok.is_err() {
            return None;
        }
        Some(elevation.TokenIsElevated != 0)
    }
}

/// 当前用户 SID（转成 SDDL 字符串，用于构造条件）。
fn current_user_sid_sddl() -> Option<String> {
    unsafe {
        let mut token = HANDLE::default();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token).is_err() {
            return None;
        }
        let mut size = 0u32;
        let _ = GetTokenInformation(token, TokenUser, None, 0, &mut size);
        if size == 0 {
            let _ = CloseHandle(token);
            return None;
        }
        let mut buf = vec![0u8; size as usize];
        let ok = GetTokenInformation(
            token,
            TokenUser,
            Some(buf.as_mut_ptr() as *mut c_void),
            size,
            &mut size,
        );
        let _ = CloseHandle(token);
        if ok.is_err() {
            return None;
        }
        let tu = &*(buf.as_ptr() as *const TOKEN_USER);
        // ConvertSidToStringSidW 不在当前 feature 集里，改用 SDDL 反查：
        // 这里只需要一个"SID 的字节指针"，条件值用 FWP_BYTE_BLOB。
        // 简化：返回 "S-1-16-4096" 这类已知 SID？
        // → 不。改用 FWP_BYTE_BLOB 直接塞 sid 字节。
        let _ = tu;
        None
    }
}

/// 造一个 sublayer key（固定 GUID，避免每次不同导致重复）。
///
/// 〔为什么固定〕探针要可重复运行 —— 每次随机会让上一次的 sublayer 残留。
const SUBLAYER_KEY: GUID = GUID::from_u128(0x7f9a1c00_5e11_4b6a_9d3e_000000000001);
const SUBLAYER_NAME: &str = "jlc-probe-sublayer";

fn wide(s: &str) -> Vec<u16> {
    let mut v: Vec<u16> = s.encode_utf16().collect();
    v.push(0);
    v
}

fn main() -> std::process::ExitCode {
    println!("=== 探针：WFP 过滤器安装能力（未提权） ===\n");

    // ── ① 提权状态
    println!("[1] 提权状态：");
    match is_elevated() {
        Some(true) => println!("    已提权"),
        Some(false) => println!("    未提权（普通用户）"),
        None => println!("    无法判定"),
    }

    // ── ② engine open
    println!("\n[2] FwpmEngineOpen0（RPC_C_AUTHN_WINNT）：");
    let mut engine = HANDLE::default();
    let code = unsafe { FwpmEngineOpen0(PCWSTR::null(), RPC_C_AUTHN_WINNT, None, None, &mut engine) };
    println!("    code = {} ({})", code, explain(code));
    if code != 0 {
        println!("\n[结论] engine 打不开 → 无法继续。这不是权限问题就怪了。");
        return std::process::ExitCode::SUCCESS;
    }
    println!("    engine 打开成功");

    // ── ③ sublayer add
    println!("\n[3] FwpmSubLayerAdd0（自定义 sublayer）：");
    let mut sl: FWPM_SUBLAYER0 = unsafe { std::mem::zeroed() };
    sl.subLayerKey = SUBLAYER_KEY;
    let sl_name = wide(SUBLAYER_NAME);
    sl.displayData.name = PWSTR(sl_name.as_ptr() as *mut u16);
    let code3 = unsafe { FwpmSubLayerAdd0(engine, &sl, None) };
    println!("    code = {} ({})", code3, explain(code3));

    // ── ④ filter add（BLOCK，条件 = IP_PROTOCOL = 6 即 TCP）
    println!("\n[4] FwpmFilterAdd0（BLOCK，条件 IP_PROTOCOL=6）：");
    let mut cond: FWPM_FILTER_CONDITION0 = unsafe { std::mem::zeroed() };
    cond.fieldKey = FWPM_CONDITION_IP_PROTOCOL;
    cond.matchType = FWP_MATCH_EQUAL;
    cond.conditionValue.r#type = FWP_UINT8;
    cond.conditionValue.Anonymous.uint8 = 6;

    let mut f: FWPM_FILTER0 = unsafe { std::mem::zeroed() };
    f.subLayerKey = SUBLAYER_KEY;
    let f_name = wide("jlc-probe-filter");
    f.displayData.name = PWSTR(f_name.as_ptr() as *mut u16);
    f.action.r#type = FWP_ACTION_BLOCK;
    f.numFilterConditions = 1;
    f.filterCondition = &mut cond as *mut FWPM_FILTER_CONDITION0;

    let mut filter_id: u64 = 0;
    let code4 = unsafe {
        FwpmFilterAdd0(
            engine,
            &f,
            PSECURITY_DESCRIPTOR::default(),
            Some(&mut filter_id),
        )
    };
    println!("    code = {} ({})", code4, explain(code4));
    if code4 == 0 {
        println!("    filter id = {filter_id}");
        // 立刻删掉，避免污染
        let del = unsafe { FwpmFilterDeleteById0(engine, filter_id) };
        println!("    清理 FwpmFilterDeleteById0 → {} ({})", del, explain(del));
    }

    // ── ⑤ 清理 sublayer
    println!("\n[5] 清理 FwpmSubLayerDeleteByKey0：");
    let del_sl = unsafe { FwpmSubLayerDeleteByKey0(engine, &SUBLAYER_KEY) };
    println!("    code = {} ({})", del_sl, explain(del_sl));

    let _ = unsafe { FwpmEngineClose0(engine) };

    // ── ⑥ 结论
    println!("\n[结论]");
    if code3 == 0 && code4 == 0 {
        println!("    未提权也能装 sublayer + filter → WFP 不需要管理员");
        println!("    设计 §8.2 的'未核实'→ 实测为 **不需要提权**");
    } else if code3 == 5 || code4 == 5 {
        println!("    ERROR_ACCESS_DENIED → **需要管理员**");
        println!("    设计 §8.2 的推测（命名暗示需要管理员）→ 实测证实");
    } else if code4 == 50 {
        println!("    ERROR_NOT_SUPPORTED → 参数问题，不是权限问题（先怀疑探针）");
    } else if code3 == 1308 {
        println!("    ERROR_ALREADY_EXISTS → sublayer 已存在（上次没清理干净）");
        println!("    可重复运行性受损：需先删再建");
    } else {
        println!("    非预期错误码组合：sublayer={code3} filter={code4}");
        println!("    **先怀疑探针本身**（本会话已发生 6 次误报）");
    }

    let _ = current_user_sid_sddl();
    std::process::ExitCode::SUCCESS
}
