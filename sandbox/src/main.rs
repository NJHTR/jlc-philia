//! JLC 受限令牌沙箱。
//!
//! **为什么有这个东西**（docs/sandbox-feasibility.md §5）：
//! 进程内路径校验只保护"通过工具"这一条路。而 agent 有 `run_command`，
//! 它可以跑 `echo x > ..\outside.txt` —— 这条路完全绕过工具层。
//! 所以必须有 OS 级的兜底。
//!
//! **三层策略**（同文档 §5.1，取自 codex 的 `workspace_acl.rs`）：
//!   ① 降低令牌权限（`WRITE_RESTRICTED | LUA_TOKEN | DISABLE_MAX_PRIVILEGE`）
//!   ② 给**受限令牌的 SID** 授予工作区写权限（GRANT_ACCESS）
//!   ③ 在工作区内的敏感子目录上加 DENY_ACCESS
//!
//! 关键点：**这是白名单，不是黑名单**。
//! 没有第 ② 步的授权，受限令牌什么都写不了——所以"能写工作区"是显式授予的，
//! 其余默认不可写。我们不需要枚举 "C:\Windows 不能写"，因为受限令牌本来就没有
//! 管理员组权限。
//!
//! **验收原则**（同文档 §5）：反例必须能区分有无沙箱。
//! 用 `~\Documents\probe.txt`，不要用 `C:\Windows\probe.txt`（后者本来就写不了）。
//!
//! 退出码约定（docs/sandbox-language-choice.md §5.2）：
//!   0     命令成功
//!   非 0  命令自己的退出码
//!   125   沙箱自身失败（无法创建令牌等）
//!   126   被沙箱拒绝（权限错误）

use std::ffi::OsStr;
use std::os::windows::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use serde::Deserialize;

use windows::core::{PCWSTR, PWSTR};
use windows::Win32::Foundation::{CloseHandle, HANDLE, HLOCAL, LocalFree, WIN32_ERROR};
use windows::Win32::Security::Authorization::{
    GetNamedSecurityInfoW, SetEntriesInAclW, SetNamedSecurityInfoW, ACCESS_MODE,
    EXPLICIT_ACCESS_W, GRANT_ACCESS, SE_FILE_OBJECT, TRUSTEE_IS_SID, TRUSTEE_IS_UNKNOWN, TRUSTEE_W,
};
use windows::Win32::Security::{
    ACL, ACE_FLAGS, CONTAINER_INHERIT_ACE, CreateRestrictedToken, CreateWellKnownSid,
    DACL_SECURITY_INFORMATION, SID_AND_ATTRIBUTES, WELL_KNOWN_SID_TYPE, WinWorldSid,
    DISABLE_MAX_PRIVILEGE, GetTokenInformation, LUA_TOKEN, OBJECT_INHERIT_ACE, PSECURITY_DESCRIPTOR,
    PSID, TOKEN_ACCESS_MASK, TOKEN_ALL_ACCESS, TOKEN_INFORMATION_CLASS, TOKEN_USER, TokenUser,
    WRITE_RESTRICTED,
};
use windows::Win32::System::Threading::{
    CreateProcessAsUserW, GetCurrentProcess, GetExitCodeProcess, OpenProcessToken,
    PROCESS_CREATION_FLAGS, PROCESS_INFORMATION, STARTUPINFOW, WaitForSingleObject,
    CREATE_UNICODE_ENVIRONMENT, INFINITE,
};
use windows::Win32::Security::SECURITY_ATTRIBUTES;

const EXIT_SANDBOX_FAILED: u8 = 125;
const EXIT_SANDBOX_DENIED: u8 = 126;

/// 沙箱策略。字段名与 docs/sandbox-language-choice.md §5.2 一致。
#[derive(Debug, Deserialize)]
struct Policy {
    #[serde(default = "default_write_scope")]
    write_scope: String,
    workspace: PathBuf,
    #[serde(default)]
    protect_subdirs: Vec<String>,
}

fn default_write_scope() -> String {
    "workspace".to_string()
}

type Res<T> = Result<T, String>;

fn main() -> ExitCode {
    match run() {
        Ok(code) => ExitCode::from(code),
        Err(e) => {
            eprintln!("jlc-sandbox: {e}");
            ExitCode::from(EXIT_SANDBOX_FAILED)
        }
    }
}

fn run() -> Res<u8> {
    let args: Vec<String> = std::env::args().skip(1).collect();

    // 用法：jlc-sandbox --policy <file> -- <command...>
    let policy_pos = args
        .iter()
        .position(|a| a == "--policy")
        .ok_or("缺少 --policy")?;
    let policy_path = args.get(policy_pos + 1).ok_or("--policy 后面要跟文件路径")?;
    let sep = args
        .iter()
        .position(|a| a == "--")
        .ok_or("缺少 -- 分隔符")?;
    let command: Vec<String> = args.iter().skip(sep + 1).cloned().collect();
    if command.is_empty() {
        return Err("-- 后面要跟要执行的命令".into());
    }

    let policy_text = std::fs::read_to_string(policy_path)
        .map_err(|e| format!("读不到策略文件 {policy_path}: {e}"))?;
    let policy: Policy =
        serde_json::from_str(&policy_text).map_err(|e| format!("策略文件格式错误: {e}"))?;
    if policy.write_scope != "workspace" {
        return Err(format!(
            "不支持的 write_scope={}（当前只支持 workspace）",
            policy.write_scope
        ));
    }

    // ① 创建受限令牌
    let token = unsafe { create_restricted_token() }?;

    // ② 取受限令牌的 SID —— ACL 的 trustee 必须是它，不是 Everyone
    let (sid_buf, sid) = match unsafe { token_user_sid(token) } {
        Ok(v) => v,
        Err(e) => {
            unsafe { let _ = CloseHandle(token); }
            return Err(e);
        }
    };

    // ③ 白名单：给受限 SID 授予工作区写权限
    let workspace = match policy.workspace.canonicalize() {
        Ok(p) => p,
        Err(e) => {
            unsafe { let _ = CloseHandle(token); }
            return Err(format!("工作区不存在 {:?}: {e}", policy.workspace));
        }
    };
    if let Err(e) = unsafe { set_ace(&workspace, sid, GRANT_ACCESS) } {
        unsafe { let _ = CloseHandle(token); }
        return Err(format!("授予工作区写权限失败: {e}"));
    }

    // ④ 工作区内仍要保护的子目录
    for sub in &policy.protect_subdirs {
        let target = workspace.join(sub);
        if target.exists() {
            if let Err(e) = unsafe { set_ace(&target, sid, ACCESS_MODE(3)) } {
                // DENY_ACCESS = 3；用数值避免多导入
                eprintln!("jlc-sandbox: 保护 {sub} 失败: {e}");
            }
        }
    }

    // ⑤ 执行
    let code = unsafe { spawn_with_token(token, &command) };
    unsafe { let _ = CloseHandle(token); }
    // sid_buf 在这里才释放——保证 ACL 操作期间 SID 有效
    drop(sid_buf);

    Ok(map_exit_code(code?))
}

/// 被拒绝时统一映射到 126，其余原样透出。
fn map_exit_code(code: u32) -> u8 {
    // Windows 的 ERROR_ACCESS_DENIED = 5
    if code == 5 {
        EXIT_SANDBOX_DENIED
    } else if code <= 255 {
        code as u8
    } else {
        1
    }
}

unsafe fn create_restricted_token() -> Res<HANDLE> {
    unsafe {
        let mut process_token = HANDLE::default();
        OpenProcessToken(
            GetCurrentProcess(),
            TOKEN_ACCESS_MASK(TOKEN_ALL_ACCESS.0),
            &mut process_token,
        )
        .map_err(|e| format!("OpenProcessToken: {e}"))?;

        let flags = DISABLE_MAX_PRIVILEGE | LUA_TOKEN | WRITE_RESTRICTED;

        // ★ 关键：必须传 SidsToRestrict，否则 WRITE_RESTRICTED 会把**你自己**的
        // 用户 SID 也变成 deny-only，导致连 System32 里的 exe 都读不了
        // （实测症状：cmd 内建命令能跑，任何 exe 都 Access denied）。
        //
        // 正确做法（照 codex windows-sandbox-rs/src/token.rs）：
        // 只把 Everyone 放进 restricting SIDs —— 这样"匿名/所有人"的写权限被剥夺，
        // 而你自己的用户 SID 仍然保有读权限。
        let mut everyone_buf = vec![0u8; 68]; // SECURITY_MAX_SID_SIZE
        let mut everyone_size: u32 = everyone_buf.len() as u32;
        let psid_everyone = PSID(everyone_buf.as_mut_ptr() as *mut core::ffi::c_void);
        CreateWellKnownSid(WinWorldSid, None, psid_everyone, &mut everyone_size)
            .map_err(|e| format!("CreateWellKnownSid: {e}"))?;

        let entries = [SID_AND_ATTRIBUTES {
            Sid: psid_everyone,
            Attributes: 0,
        }];

        // 对照实验：JLC_SB_MODE 控制 Everyone 是 restrict 还是 disable
        //   restrict —— Everyone 加入 restricting 集合（访问检查取交集）
        //   disable  —— Everyone 标记为 deny-only（只匹配 deny ACE）
        //   none     —— 不处理 Everyone（相当于只有 WRITE_RESTRICTED 自带的行为）
        let mode = std::env::var("JLC_SB_MODE").unwrap_or_else(|_| "restrict".into());
        let (sidstodisable, sidstorestrict) = match mode.as_str() {
            "disable" => (Some(&entries[..]), None),
            "none" => (None, None),
            _ => (None, Some(&entries[..])),
        };

        let mut restricted = HANDLE::default();
        let result = CreateRestrictedToken(
            process_token,
            flags,
            sidstodisable,
            None,
            sidstorestrict,
            &mut restricted,
        );
        let _ = CloseHandle(process_token);
        result.map_err(|e| format!("CreateRestrictedToken: {e}"))?;
        Ok(restricted)
    }
}

/// 取令牌的 user SID，返回（缓冲区，SID 指针）。
/// 缓冲区必须活得比 SID 久——调用方负责持有它。
unsafe fn token_user_sid(token: HANDLE) -> Res<(Vec<u8>, PSID)> {
    unsafe {
        let mut needed: u32 = 0;
        let _ = GetTokenInformation(token, TokenUser, None, 0, &mut needed);
        if needed == 0 {
            return Err("GetTokenInformation 返回 0 长度".into());
        }
        let mut buf = vec![0u8; needed as usize];
        GetTokenInformation(
            token,
            TokenUser,
            Some(buf.as_mut_ptr() as *mut core::ffi::c_void),
            needed,
            &mut needed,
        )
        .map_err(|e| format!("GetTokenInformation: {e}"))?;

        // TOKEN_USER 的第一个字段是 SID_AND_ATTRIBUTES，其 Sid 是 PSID
        let user = buf.as_ptr() as *const TOKEN_USER;
        let sid = (*user).User.Sid;
        Ok((buf, sid))
    }
}

fn to_wide(path: &Path) -> Vec<u16> {
    let mut v: Vec<u16> = OsStr::new(path).encode_wide().collect();
    v.push(0);
    v
}

const FILE_WRITE_MASK: u32 = 0x4000_0000 // GENERIC_WRITE
    | 0x0000_0002 // DELETE
    | 0x0000_0004 // FILE_APPEND_DATA
    | 0x0000_0100 // FILE_WRITE_ATTRIBUTES
    | 0x0001_0000; // DELETE_CHILD

unsafe fn set_ace(path: &Path, sid: PSID, mode: ACCESS_MODE) -> Res<()> {
    unsafe {
        let wide = to_wide(path);

        let mut old_dacl: *mut ACL = std::ptr::null_mut();
        let mut sd = PSECURITY_DESCRIPTOR::default();
        let code: WIN32_ERROR = GetNamedSecurityInfoW(
            PCWSTR(wide.as_ptr()),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            None,
            None,
            Some(&mut old_dacl),
            None,
            &mut sd,
        );
        if code.0 != 0 {
            return Err(format!("GetNamedSecurityInfoW 失败，错误码 {}", code.0));
        }

        let trustee = TRUSTEE_W {
            pMultipleTrustee: std::ptr::null_mut(),
            MultipleTrusteeOperation:
                windows::Win32::Security::Authorization::NO_MULTIPLE_TRUSTEE,
            TrusteeForm: TRUSTEE_IS_SID,
            TrusteeType: TRUSTEE_IS_UNKNOWN,
            ptstrName: PWSTR(sid.0 as *mut u16),
        };

        let mut explicit: EXPLICIT_ACCESS_W = std::mem::zeroed();
        explicit.grfAccessPermissions = FILE_WRITE_MASK;
        explicit.grfAccessMode = mode;
        explicit.grfInheritance = ACE_FLAGS(CONTAINER_INHERIT_ACE.0 | OBJECT_INHERIT_ACE.0);
        explicit.Trustee = trustee;

        let mut new_dacl: *mut ACL = std::ptr::null_mut();
        let code2 = SetEntriesInAclW(Some(std::slice::from_ref(&explicit)), Some(old_dacl), &mut new_dacl);
        if code2.0 != 0 {
            let _ = LocalFree(HLOCAL(sd.0));
            return Err(format!("SetEntriesInAclW 失败，错误码 {}", code2.0));
        }

        let code3 = SetNamedSecurityInfoW(
            PWSTR(wide.as_ptr() as *mut u16),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            None,
            None,
            Some(new_dacl),
            None,
        );
        let _ = LocalFree(HLOCAL(new_dacl as *mut core::ffi::c_void));
        let _ = LocalFree(HLOCAL(sd.0));
        if code3.0 != 0 {
            return Err(format!("SetNamedSecurityInfoW 失败，错误码 {}", code3.0));
        }
        Ok(())
    }
}

unsafe fn spawn_with_token(token: HANDLE, command: &[String]) -> Res<u32> {
    unsafe {
        // Windows 只接受单一命令行，参数要自己拼
        let cmdline = command
            .iter()
            .map(|p| quote(p))
            .collect::<Vec<_>>()
            .join(" ");
        let mut cmdline_wide: Vec<u16> = OsStr::new(&cmdline).encode_wide().collect();
        cmdline_wide.push(0);

        // 必须显式传标准句柄：不设 STARTF_USESTDHANDLES 时子进程拿不到 stdout/stderr，
        // 调用方会看到"什么都没输出"，从而无法区分成功与失败。
        let mut si: STARTUPINFOW = std::mem::zeroed();
        si.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
        si.dwFlags = windows::Win32::System::Threading::STARTF_USESTDHANDLES;
        si.hStdInput = windows::Win32::System::Console::GetStdHandle(
            windows::Win32::System::Console::STD_INPUT_HANDLE,
        )
        .unwrap_or_default();
        si.hStdOutput = windows::Win32::System::Console::GetStdHandle(
            windows::Win32::System::Console::STD_OUTPUT_HANDLE,
        )
        .unwrap_or_default();
        si.hStdError = windows::Win32::System::Console::GetStdHandle(
            windows::Win32::System::Console::STD_ERROR_HANDLE,
        )
        .unwrap_or_default();

        // ★ 关键：受限令牌下必须显式指定桌面，否则访问不了窗口站，
        // 进程会启动失败（表现为"任何 exe 都跑不起来，只有 cmd 内建命令能跑"）。
        // 依据：codex windows-sandbox-rs/src/process.rs 的注释——
        //   "if lpDesktop is not set when launching with a restricted token.
        //    Point explicitly at the interactive desktop or a private desktop."
        let mut desktop_wide: Vec<u16> = OsStr::new("winsta0\\default")
            .encode_wide()
            .collect();
        desktop_wide.push(0);
        si.lpDesktop = PWSTR(desktop_wide.as_mut_ptr());

        let mut pi: PROCESS_INFORMATION = std::mem::zeroed();

        let sa = SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: std::ptr::null_mut(),
            bInheritHandle: true.into(),
        };

        CreateProcessAsUserW(
            token,
            PCWSTR::null(),
            PWSTR(cmdline_wide.as_mut_ptr()),
            Some(&sa),
            Some(&sa),
            true,
            PROCESS_CREATION_FLAGS(CREATE_UNICODE_ENVIRONMENT.0),
            None,
            PCWSTR::null(),
            &si,
            &mut pi,
        )
        .map_err(|e| {
            let code = e.code().0 as u32;
            format!(
                "CreateProcessAsUserW 失败，错误码 {}{}",
                code,
                if code == 5 { "（ACCESS_DENIED）" } else { "" }
            )
        })?;

        WaitForSingleObject(pi.hProcess, INFINITE);
        let mut code: u32 = 0;
        GetExitCodeProcess(pi.hProcess, &mut code).map_err(|e| format!("GetExitCodeProcess: {e}"))?;
        let _ = CloseHandle(pi.hThread);
        let _ = CloseHandle(pi.hProcess);
        Ok(code)
    }
}

/// 给命令行参数加引号（Windows 需要）。
fn quote(s: &str) -> String {
    if !s.contains(' ') && !s.contains('\t') && !s.contains('"') {
        return s.to_string();
    }
    format!("\"{}\"", s.replace('"', "\\\""))
}

// 未使用的导入：TOKEN_INFORMATION_CLASS 用于类型说明
#[allow(dead_code)]
fn _unused(_: TOKEN_INFORMATION_CLASS) {}
