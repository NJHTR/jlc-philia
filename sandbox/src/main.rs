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
    ConvertStringSidToSidW, EXPLICIT_ACCESS_W, GRANT_ACCESS, SE_FILE_OBJECT, TRUSTEE_IS_SID,
    TRUSTEE_IS_UNKNOWN, TRUSTEE_W,
};
use windows::Win32::Security::{
    ACL, ACE_FLAGS, CONTAINER_INHERIT_ACE, CreateRestrictedToken, CreateWellKnownSid,
    DACL_SECURITY_INFORMATION, LABEL_SECURITY_INFORMATION, SID_AND_ATTRIBUTES, WELL_KNOWN_SID_TYPE, WinWorldSid,
    DISABLE_MAX_PRIVILEGE, GetTokenInformation, LUA_TOKEN, OBJECT_INHERIT_ACE, PSECURITY_DESCRIPTOR,
    PSID, TOKEN_ACCESS_MASK, TOKEN_ALL_ACCESS, TOKEN_INFORMATION_CLASS, TOKEN_USER, TokenGroups,
    TokenUser,
    WRITE_RESTRICTED,
    // D2：Low 完整性
    SetTokenInformation, TokenIntegrityLevel, TOKEN_MANDATORY_LABEL,
};
use windows::Win32::System::Threading::{
    CreateProcessAsUserW, GetCurrentProcess, GetExitCodeProcess, OpenProcessToken,
    ResumeThread,
    PROCESS_CREATION_FLAGS, PROCESS_INFORMATION, STARTUPINFOW, WaitForSingleObject,
    CREATE_UNICODE_ENVIRONMENT, INFINITE,
};
use windows::Win32::Security::SECURITY_ATTRIBUTES;
use windows::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
    SetInformationJobObject, JOB_OBJECT_LIMIT, JOB_OBJECT_LIMIT_ACTIVE_PROCESS,
    JOB_OBJECT_LIMIT_PROCESS_MEMORY, JOB_OBJECT_LIMIT_JOB_MEMORY, JOB_OBJECT_LIMIT_JOB_TIME,
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
};

/*
 * ★★★★★ 第 86 项：`acl_repair` 已移入库（`pub mod acl_repair`）->
 * 这里改为**引用库**而不是编译第二份。
 *
 * 〔★★★★ 为什么（修的真实缺口）〕
 * 原先是 `mod acl_repair;` -> 该模块**只属于 CLI** ->
 * `cargo test --lib` **编译不到它** -> **781 行零单测**。
 * 移入库后：①测试可执行 ②不会编译两份 ③库的测试能保护 CLI。
 */
use jlc_sandbox::acl_repair;
/*
 * ★★★★★ 第 87 项：`recon` 已移入库（`pub mod recon`）-> 这里改为**引用库**。
 *
 * 〔★★★★ 顺带修正一条**过时的注释**〕
 * 原注释写「A10：模块在 lib.rs 里，bin 通过 use 引用，避免编译两份」——
 * 但当时 `recon` **并不在** `lib.rs` 里（是 `mod recon;` 编译进 bin）。
 * **注释声称的事实在当时是假的** -> 本项才真正把它放进 lib，注释才成立。
 */
use jlc_sandbox::recon;

/* ★★★★★ 第 89 项：改为引用库里的同一份（避免两处漂移；design.md:2141-2142）。 */
use jlc_sandbox::exit_code::{EXIT_SANDBOX_DENIED, EXIT_SANDBOX_FAILED};

/// 沙箱策略。字段名与 docs/sandbox-language-choice.md §5.2 一致。
#[derive(Debug, Deserialize)]
struct Policy {
    #[serde(default = "default_write_scope")]
    write_scope: String,
    workspace: PathBuf,
    #[serde(default)]
    protect_subdirs: Vec<String>,
    /*
     * ★ D3：私有临时目录（绝对路径）。
     *
     * 〔为什么由 policy 给而不是沙箱自己建〕
     * 临时目录的生命周期属于**会话**，不属于单次命令 ——
     * 沙箱是短命进程，它建的目录没人清理。
     * 调用方（serve）持有会话，由它建、由它删。
     *
     * 〔不给时怎么办〕不授予临时写权限 —— 与当前行为一致（不发散）。
     */
    #[serde(default)]
    temp_dir: Option<PathBuf>,

    /*
     * ★ 第 33 步：资源配额（§8.1.5.1 实测嵌套下有效）。
     *
     * 〔为什么全可选〕不设 = 不限制。给默认值会让运维以为"有保护"，
     * 而合理配额取决于工作负载（npm install 与 grep 差几个数量级）。
     *
     * 〔为什么只这两项〕
     * 只有 ACTIVE_PROCESS / PROCESS_MEMORY 被实测证明有效。
     * JOB_MEMORY 与 CPU 时间**未实测** —— 不装，免得给出假保证。
     */
    #[serde(default)]
    max_processes: Option<u32>,
    #[serde(default)]
    max_process_memory_bytes: Option<u64>,
    /*
     * ★ 第 44 步（实测见 §54.2）：整树内存上限。
     *
     * 〔与 max_process_memory_bytes 的区别〕
     * 前者限制**单个**进程；这个限制**所有进程之和**。
     * 两者独立检查，都设时以更严的为准。
     */
    #[serde(default)]
    max_job_memory_bytes: Option<u64>,
    /*
     * ★ 第 44 步（实测见 §54.3）：整树 CPU 时间上限（毫秒）。
     *
     * 〔为什么单位是毫秒而不是 100ns〕
     * policy.json 是给人看的；毫秒是自然单位。
     * 换算成 Win32 的 100ns 在这里做。
     */
    #[serde(default)]
    max_cpu_time_ms: Option<u64>,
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

/// 修复：给目录补一条"当前用户完全控制"ACE。
///
/// 〔返回什么〕退出码 —— **只有 verified 才返回 0**。
/// 只验证：当前用户对该目录是否有完全控制（强验证）。
///
/// 〔为什么单独一个入口〕
/// 证明「强验证 > 中强度」需要能把验证**单独观察**：
///   · 修复前 → false（没有我们的 ACE）
///   · 修复后 → true
/// 只有这样才能证明它真的在读 ACE，而不是只看 API 返回值。
fn run_check_full_access(target: &Path) -> Res<u8> {
    if !target.is_dir() {
        eprintln!("jlc-sandbox-denied: --check-full-access 需要一个目录");
        return Ok(EXIT_SANDBOX_DENIED);
    }
    let ok = acl_repair::check_full_access(target);
    println!("has-full-access={ok}");
    Ok(if ok { 0 } else { EXIT_SANDBOX_DENIED })
}

/// 采集侦察数据，输出 NDJSON。
///
/// 〔为什么每行一个 JSON〕流式友好；单条解析失败不影响其它条。
fn run_recon() -> Res<u8> {
    let elevated = recon::is_elevated();
    println!("{}", json_line("elevated", &serde_json::json!(elevated)));

    match recon::list_local_users() {
        Ok(users) => println!("{}", json_line("accounts", &serde_json::json!(users))),
        Err(e) => println!("{}", json_line("accounts-error", &serde_json::json!(e))),
    }

    match recon::list_local_groups() {
        Ok(groups) => println!("{}", json_line("groups", &serde_json::json!(groups))),
        Err(e) => println!("{}", json_line("groups-error", &serde_json::json!(e))),
    }

    /*
     * 〔为什么 WFP 单独一种输出形态〕
     * 它可能是 "有规则列表" 或 "查不到" —— 两者不能混。
     * 查不到时 doctor 要报 warn，而不是当成"没规则"。
     */
    match recon::list_wfp_rules() {
        recon::WfpRecon::Ok(rules) => {
            println!("{}", json_line("wfp-rules", &serde_json::json!(rules)));
        }
        recon::WfpRecon::Unavailable(reason) => {
            println!("{}", json_line("wfp-unavailable", &serde_json::json!(reason)));
        }
    }

    Ok(0)
}

/// 拼一行 NDJSON。
fn json_line(kind: &str, payload: &serde_json::Value) -> String {
    serde_json::json!({ "kind": kind, "data": payload }).to_string()
}

fn run_repair_grant(target: &Path) -> Res<u8> {
    if !target.exists() {
        eprintln!("jlc-sandbox-denied: REPAIR_REFUSED —— 路径不存在: {}", target.display());
        return Ok(EXIT_SANDBOX_DENIED);
    }
    if !target.is_dir() {
        /*
         * 〔为什么非目录直接拒〕
         * 设计 §9.4 的修复对象是**目录**（补 ACE 会带继承标志）。
         * 对文件做继承 ACE 没有意义。
         */
        eprintln!("jlc-sandbox-denied: REPAIR_REFUSED —— 不是目录: {}", target.display());
        return Ok(EXIT_SANDBOX_DENIED);
    }

    let outcome = acl_repair::grant_current_user_full_control(target);

    println!("completed={}", outcome.completed);
    println!("verified={}", outcome.verified);
    if let (Some(b), Some(a)) = (outcome.ace_count_before, outcome.ace_count_after) {
        println!("ace-count={b}->{a}");
    }

    if outcome.verified {
        Ok(0)
    } else if outcome.failure == Some(acl_repair::RepairFailure::Refused) {
        Ok(EXIT_SANDBOX_DENIED)
    } else {
        Ok(EXIT_SANDBOX_FAILED)
    }
}

/// 修复：移除外来包 ACE（`S-1-15-2-*`）。
///
/// 〔第 48 步起已实现〕本想写"未实现，只拒绝" ——
/// 实现之后忘了改退出码，实测发现 verified=true 但退出码 126。
/// **退出码必须与 verified 一致**（§9.4：信任 verification）。
fn run_repair_remove_package(target: &Path) -> Res<u8> {
    if !target.is_dir() {
        eprintln!("jlc-sandbox-denied: REPAIR_REFUSED —— 不是目录: {}", target.display());
        return Ok(EXIT_SANDBOX_DENIED);
    }

    let outcome = acl_repair::remove_foreign_package_aces(target);

    println!("completed={}", outcome.completed);
    println!("verified={}", outcome.verified);
    if let (Some(b), Some(a)) = (outcome.ace_count_before, outcome.ace_count_after) {
        println!("ace-count={b}->{a}");
    }

    if outcome.verified {
        Ok(0)
    } else if outcome.failure == Some(acl_repair::RepairFailure::Refused) {
        Ok(EXIT_SANDBOX_DENIED)
    } else {
        Ok(EXIT_SANDBOX_FAILED)
    }
}

fn run() -> Res<u8> {
    let args: Vec<String> = std::env::args().skip(1).collect();

    /*
     * ★ 第 46 步：修复子命令。
     *
     * 〔为什么在解析 --policy 之前〕
     * 修复模式不需要 policy，也不需要受限令牌。
     * 放在前面能让用法更清晰：两种模式互斥。
     */
    /*
     * ★ 第 50 步：采集侦察数据（doctor 的输入）。
     *
     * 〔为什么输出 NDJSON〕CLI 与 TS 都能直接解析，
     * 不需要设计一套自己的文本格式。
     */
    if args.iter().any(|a| a == "--recon") {
        return run_recon();
    }
    if let Some(pos) = args.iter().position(|a| a == "--repair-grant") {
        let target = args.get(pos + 1).ok_or("--repair-grant 后面要跟目录路径")?;
        return run_repair_grant(Path::new(target));
    }
    /*
     * ★ 第 47 步：只验证不修复 —— 用于证明强验证真的在比对 ACE。
     */
    if let Some(pos) = args.iter().position(|a| a == "--check-full-access") {
        let target = args.get(pos + 1).ok_or("--check-full-access 后面要跟目录路径")?;
        return run_check_full_access(Path::new(target));
    }
    if let Some(pos) = args.iter().position(|a| a == "--repair-remove-package") {
        let target = args.get(pos + 1).ok_or("--repair-remove-package 后面要跟目录路径")?;
        return run_repair_remove_package(Path::new(target));
    }

    // 用法：jlc-sandbox --policy <file> -- <command...>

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

    let workspace = match policy.workspace.canonicalize() {
        Ok(p) => p,
        Err(e) => return Err(format!("工作区不存在 {:?}: {e}", policy.workspace)),
    };

    /*
     * ★ 第 14 步 ①：启动时探测是否在外部 Job 里。
     *
     * 〔为什么必须探测并如实报告〕§21.3 实测：宿主（Electron/IDE/终端）
     * 通常已把整棵进程树放进一个 Job。Windows 嵌套 Job 的规则是
     * "内层不拥有生命周期"，所以内层 Job 的 Terminate / KILL_ON_JOB_CLOSE
     * **返回成功但杀不掉**。
     *
     * 〔为什么不能静默〕这是"看起来会成功"的失败。
     * 假装有 Job 保护比明确说"已降级"更危险 ——
     * 前者会让调用方以为后台进程会被清理。
     */
    let job_nested = is_in_external_job();
    if job_nested {
        /*
         * 〔为什么用 stderr 而不是 stdout〕
         * stdout 是命令的输出，混进诊断信息会污染结果；
         * stderr 是"宿主/沙箱要说的话"，语义正确。
         * 前缀 jlc-sandbox: 让上层能用行首匹配识别（§9.1）。
         */
        eprintln!(
            "jlc-sandbox-note: job-degraded —— 本进程在外部 Job 内，Job 的进程清理保证不成立，改用 PID 树兜底"
        );
    }

    // ── 照 DSH sandbox-windows-acl 的四步 ──────────────
    //
    // ① 打开当前进程令牌（CreateRestrictedToken 的输入）
    let base = unsafe { open_current_token() }?;

    // ② 找 logon SID —— **这是原实现漏掉的，也是外部 exe 无法执行的根因**
    //    DSH 注释原话："The restricted token needs it for WinSta0/desktop and
    //    other per-logon objects."
    let (logon_buf, logon_sid) = match unsafe { find_logon_sid(base) } {
        Ok(v) => v,
        Err(e) => {
            unsafe { let _ = CloseHandle(base); }
            return Err(e);
        }
    };

    // ③ 派生这个工作区的私有写 SID（S-1-4-x-y，从规范路径 sha256 得出）
    //    为什么用私有 SID 而不是用户 SID：访问检查取所有 SID 的交集，
    //    授给用户 SID 在 restricted 令牌下无效（实测验证过）。
    let ws_sid_sddl = workspace_write_sid(&workspace);
    let (ws_sid_buf, ws_sid) = match unsafe { sid_from_sddl(&ws_sid_sddl) } {
        Ok(v) => v,
        Err(e) => {
            unsafe { let _ = CloseHandle(base); }
            return Err(format!("构造工作区 SID 失败: {e}"));
        }
    };

    /*
     * ★ D3：派生**独立的**临时目录写 SID。
     *
     * 〔为什么必须与 ws_sid 不同〕
     * 工作区权限要跨会话共享；临时目录权限不能共享。
     * 两个 SID 相同就等于把两者绑死。
     *
     * 〔为什么这里有校验〕如果 temp_dir 恰好等于工作区，
     * 两个 SID 会相同 —— 那不是"特殊情况"，而是调用方搞错了。
     * 明确拒绝比静默合并好。
     */
    let temp_sid_pair: Option<(Vec<u8>, PSID)> = match policy.temp_dir.as_ref() {
        None => None,
        Some(td) => {
            /*
             * 〔必须 canonicalize 再比〕
             * Path 的 `==` 是词法比较。`C:\x\ws` 与 `C:\X\ws\` 指向同一目录
             * 但词法不等 —— 那样检查会漏过"同一目录"的情况。
             *
             * 失败时用原路径（目录可能不存在，此时后面会报"不存在"）。
             */
            let td_canon = td.canonicalize().unwrap_or_else(|_| td.clone());
            if td_canon == workspace {
                unsafe { let _ = CloseHandle(base); }
                return Err(format!(
                    "temp_dir 不能等于 workspace（否则两个写 SID 相同）: {}",
                    td.display()
                ));
            }
            /*
             * 〔用 canonical 路径派生 SID〕
             * 同一个目录的不同写法必须得到同一个 SID，
             * 否则"同一个目录"会拿到两个不同的授权 SID。
             */
            let sddl = temp_write_sid(&td_canon);
            match unsafe { sid_from_sddl(&sddl) } {
                Ok(v) => Some(v),
                Err(e) => {
                    unsafe { let _ = CloseHandle(base); }
                    return Err(format!("构造临时目录 SID 失败: {e}"));
                }
            }
        }
    };

    // Everyone
    let mut everyone_buf = vec![0u8; 68];
    let mut everyone_size: u32 = everyone_buf.len() as u32;
    let psid_everyone = PSID(everyone_buf.as_mut_ptr() as *mut core::ffi::c_void);
    unsafe {
        CreateWellKnownSid(WinWorldSid, None, psid_everyone, &mut everyone_size)
            .map_err(|e| format!("CreateWellKnownSid: {e}"))?;
    }

    // ④ 创建受限令牌：restricting = [logonSid, Everyone, workspaceSid]
    //
    // 〔诊断钩子 JLC_SB_DROP〕
    // 用于可行性实验 U10：定位"缺哪个 SID 会导致子进程起不来"。
    // 可取值：logon / everyone / ws（逗号分隔，可组合）
    // **默认空 = 三个都保留**，正常行为不受影响。
    //
    // 〔为什么这是诊断而不是功能〕
    // 去掉任何一个 SID 都会削弱隔离。它只用于对照实验，
    // 不进生产配置，也不对外暴露。
    let drop_list = std::env::var("JLC_SB_DROP").unwrap_or_default();
    let drop_logon = drop_list.split(',').any(|s| s.trim() == "logon");
    let drop_everyone = drop_list.split(',').any(|s| s.trim() == "everyone");
    let drop_ws = drop_list.split(',').any(|s| s.trim() == "ws");
    /// ★ D3 的诊断开关：剥离 temp SID（验证它确实必需）。
    let drop_temp = drop_list.split(',').any(|s| s.trim() == "temp");
    if drop_logon || drop_everyone || drop_ws || drop_temp {
        eprintln!(
            "jlc-sandbox-note: 诊断模式 —— 剥离 SID: logon={} everyone={} ws={} temp={}",
            drop_logon, drop_everyone, drop_ws, drop_temp
        );
    }

    let mut entries_vec: Vec<SID_AND_ATTRIBUTES> = Vec::new();
    if !drop_logon {
        entries_vec.push(SID_AND_ATTRIBUTES { Sid: logon_sid, Attributes: 0 });
    }
    if !drop_everyone {
        entries_vec.push(SID_AND_ATTRIBUTES { Sid: psid_everyone, Attributes: 0 });
    }
    if !drop_ws {
        entries_vec.push(SID_AND_ATTRIBUTES { Sid: ws_sid, Attributes: 0 });
    }
    /*
     * ★ D3：临时目录 SID 也进 restricting 列表。
     *
     * 〔为什么必须在 restricting 里〕
     * Windows 的访问检查对 restricting SID 是"**所有 SID 都必须允许**"。
     * 只 GRANT 目录而不把 SID 放进令牌 → 那个 SID 不在令牌里 →
     * 授权对它无效。这正是第 105 轮 U10 实测的教训：
     * 去掉 Everyone 也失败，因为交叉检查要求每个 restricting SID 都通过。
     *
     * 〔★ 这次踩的坑〕
     * 我第一次把这段 push 写在了 `let entries = entries_vec;` **之后** ——
     * 那时 entries 已经复制走了，push 到 entries_vec 完全不影响令牌。
     * 编译通过、ACE 也写进了目录，但写入仍然 EPERM。
     * 结果是"看起来实现好了，实际不生效"。
     * **顺序错了不会报错，只会静默失效。**
     */
    if let Some((_, temp_sid)) = temp_sid_pair.as_ref() {
        if !drop_temp {
            entries_vec.push(SID_AND_ATTRIBUTES { Sid: *temp_sid, Attributes: 0 });
        }
    }
    let entries = entries_vec;

    let mut token = HANDLE::default();
    unsafe {
        CreateRestrictedToken(
            base,
            DISABLE_MAX_PRIVILEGE | WRITE_RESTRICTED,
            None,
            None,
            if entries.is_empty() { None } else { Some(&entries[..]) },
            &mut token,
        )
        .map_err(|e| format!("CreateRestrictedToken: {e}"))?;
        let _ = CloseHandle(base);
    }

    // ⑤ 白名单：给**工作区 SID** 授予写权限（不是用户 SID）
    if let Err(e) = unsafe { set_ace(&workspace, ws_sid, GRANT_ACCESS) } {
        unsafe { let _ = CloseHandle(token); }
        return Err(format!("授予工作区写权限失败: {e}"));
    }

    /*
     * ★ D3：给临时目录 SID 授予写权限。
     *
     * 〔为什么必须在 restricting 条目已加入之后〕
     * 顺序上：先有 SID 在令牌里，再 GRANT 它 —— 反过来也能工作，
     * 但把"授权一个不在令牌里的 SID"当成错误更容易发现配置问题。
     *
     * 〔为什么不加 DELETE_CHILD DENY〕
     * 临时目录的语义是"用完就删"，允许删子项是刚需（npm 会删临时目录）。
     * 对它加 D1 那条 world DENY 会把工具弄坏。
     */
    if let Some((_, temp_sid)) = temp_sid_pair.as_ref() {
        if !drop_temp {
            if let Some(td) = policy.temp_dir.as_ref() {
                if td.exists() {
                    if let Err(e) = unsafe { set_ace(td, *temp_sid, GRANT_ACCESS) } {
                        unsafe { let _ = CloseHandle(token); }
                        return Err(format!("授予临时目录写权限失败: {e}"));
                    }
                } else {
                    /*
                     * 〔为什么不存在时是硬错误〕
                     * 调用方声明了 temp_dir 却没建 —— 那是编排错误。
                     * 静默跳过会让"命令能跑但临时写失败"，比启动就报错更难查。
                     */
                    unsafe { let _ = CloseHandle(token); }
                    return Err(format!("temp_dir 不存在: {}", td.display()));
                }
            }
        }
    }

    /*
     * ★ D2：Low 完整性 —— **默认关闭**（实测发现当前实现会弄坏功能）。
     *
     * 〔实测记录（§25）〕
     * 打开后：stderr 打 "D2 已应用"，但工作区内写变成 DENIED:EPERM。
     * 关掉后：工作区内写正常 WROTE。
     *
     * 〔根因〕
     * 当前 `mark_directory_low_integrity` 用普通 DACL ACE
     * （EXPLICIT_ACCESS_W + GRANT_ACCESS + GENERIC_ALL）往 SACL 写，
     * 表达的是"允许 Low 访问"，**不是"把目录完整性级别设为 Low"**。
     * 后者要用 SYSTEM_MANDATORY_LABEL_ACE（AceType 0x11，
     * Mask = SYSTEM_MANDATORY_LABEL_NO_WRITE_UP 0x1）。
     *
     * 〔为什么先关〕
     * ① 那些常量不在 windows crate 里，要手写魔术数字，风险高；
     * ② ACL 单独已能挡住工作区外的写（见 probe-d2-pre 的输出）；
     * ③ 弄坏功能比不做 D2 更糟。
     *
     * 诊断钩子 JLC_SB_DROP=d2 的语义因此反转：
     *   现在默认关；**设 JLC_SB_FORCE_D2=1** 才打开，用于后续实验。
     */
    let force_d2 = std::env::var("JLC_SB_FORCE_D2").unwrap_or_default() == "1";
    if force_d2 {
        if let Err(e) = unsafe { maybe_apply_d2(token, &workspace) } {
            unsafe { let _ = CloseHandle(token); }
            return Err(format!("应用 D2 失败: {e}"));
        }
    }

    /*
     * ★ D1：父目录删除拒绝（world DENY FILE_DELETE_CHILD）。
     *
     * 〔为什么必须在 GRANT 之后〕两条 ACE 落在同一个 DACL 上。
     * GRANT 让 workspaceSid 能写工作区；DENY 让 **所有人**都不能
     * 通过"父目录权限"删子项。Windows 的访问检查是 DENY 优先，
     * 所以结果 = "只有显式授权者能删"。
     *
     * 〔这条为什么是可选的〕诊断钩子 JLC_SB_DROP=d1 可跳过它 ——
     * 用于对照实验（验证它真的挡住了什么）。
     */
    let skip_d1 = std::env::var("JLC_SB_DROP")
        .unwrap_or_default()
        .split(',')
        .any(|s| s.trim() == "d1");
    if !skip_d1 {
        if let Err(e) = unsafe { deny_delete_child_for_world(&workspace) } {
            unsafe { let _ = CloseHandle(token); }
            return Err(format!("施加父目录删除拒绝失败: {e}"));
        }
    }

    // ⑥ 工作区内仍要保护的子目录
    for sub in &policy.protect_subdirs {
        let target = workspace.join(sub);
        if target.exists() {
            if let Err(e) = unsafe { set_ace(&target, ws_sid, ACCESS_MODE(3)) } {
                eprintln!("jlc-sandbox: 保护 {sub} 失败: {e}");
            }
        }
    }

    // ⑦ 执行
    let code = unsafe { spawn_with_token(token, &command, &policy) };
    unsafe { let _ = CloseHandle(token); }
    drop((logon_buf, ws_sid_buf, everyone_buf));

    /*
     * ★★★★★ 第 89 项：这里的退出码来自**用户命令** -> `from_sandbox = false`。
     *
     * 〔★★★★ 关键修复〕原来直接 `map_exit_code(code?)` -> 用户命令 `exit 126`
     * 会被上层当成「沙箱拒绝」-> **误判**。
     *
     * 〔★★★ 沙箱自己的失败走 `Err` 分支〕（见 `main()` 的 `Err(e)` 处理）->
     * 那条路径的 125 才是**沙箱失败**。
     */
    Ok(classify_exit(code?, false).code)
}

/// 打开当前进程令牌。
unsafe fn open_current_token() -> Res<HANDLE> {
    unsafe {
        let mut process_token = HANDLE::default();
        OpenProcessToken(
            GetCurrentProcess(),
            TOKEN_ACCESS_MASK(TOKEN_ALL_ACCESS.0),
            &mut process_token,
        )
        .map_err(|e| format!("OpenProcessToken: {e}"))?;
        Ok(process_token)
    }
}

/// 扫 TokenGroups 找 SE_GROUP_LOGON_ID（S-1-5-5-x-y）。
unsafe fn find_logon_sid(token: HANDLE) -> Res<(Vec<u8>, PSID)> {
    unsafe {
        const SE_GROUP_LOGON_ID: u32 = 0xC000_0000;
        let mut needed: u32 = 0;
        let _ = GetTokenInformation(token, TokenGroups, None, 0, &mut needed);
        if needed == 0 {
            return Err("GetTokenInformation(TokenGroups) 返回 0 长度".into());
        }
        let mut buf = vec![0u8; needed as usize];
        GetTokenInformation(
            token,
            TokenGroups,
            Some(buf.as_mut_ptr() as *mut core::ffi::c_void),
            needed,
            &mut needed,
        )
        .map_err(|e| format!("GetTokenInformation(TokenGroups): {e}"))?;

        // TOKEN_GROUPS { ULONG GroupCount; SID_AND_ATTRIBUTES Groups[] }
        let count = u32::from_le_bytes([buf[0], buf[1], buf[2], buf[3]]) as usize;
        let offset = 8; // 4 字节 count + 4 字节对齐
        for i in 0..count {
            let base = offset + i * 16; // sizeof(SID_AND_ATTRIBUTES) = 16 on x64
            if base + 16 > buf.len() {
                break;
            }
            let sid_ptr = usize::from_le_bytes([
                buf[base], buf[base + 1], buf[base + 2], buf[base + 3],
                buf[base + 4], buf[base + 5], buf[base + 6], buf[base + 7],
            ]) as *mut core::ffi::c_void;
            let attrs = u32::from_le_bytes([
                buf[base + 8], buf[base + 9], buf[base + 10], buf[base + 11],
            ]);
            if attrs & SE_GROUP_LOGON_ID == SE_GROUP_LOGON_ID && !sid_ptr.is_null() {
                return Ok((buf, PSID(sid_ptr)));
            }
        }
        Err("令牌里找不到 logon SID".into())
    }
}

/// 从工作区规范路径派生写 SID：`S-1-4-x-y`（照 DSH workspace-sid.ts）。
fn workspace_write_sid(workspace: &Path) -> String {
    use sha2::{Digest, Sha256};
    let mut h = Sha256::new();
    h.update(workspace.to_string_lossy().as_bytes());
    let d = h.finalize();
    let a = u32::from_le_bytes([d[0], d[1], d[2], d[3]]) % (2u32.pow(30) - 1) + 1;
    let b = u32::from_le_bytes([d[4], d[5], d[6], d[7]]) % (2u32.pow(30) - 1) + 1;
    format!("S-1-4-{a}-{b}")
}

/// ★ D3：从临时目录路径派生一个**独立的**写 SID。
///
/// 〔为什么单独一个函数而不是复用一个〕
/// 两个 SID 必须**不相等** —— 否则"工作区权限"与"临时目录权限"会互相串。
/// 输入不同（路径不同）→ sha256 不同 → SID 不同。
///
/// 〔为什么不加前缀区分〕
/// 路径本身就是唯一输入。若担心"工作区恰好等于临时目录"，
/// 那种情况会在调用方被拒绝（见 `run()` 里的检查）。
fn temp_write_sid(temp_dir: &Path) -> String {
    use sha2::{Digest, Sha256};
    let mut h = Sha256::new();
    h.update(temp_dir.to_string_lossy().as_bytes());
    let d = h.finalize();
    let a = u32::from_le_bytes([d[0], d[1], d[2], d[3]]) % (2u32.pow(30) - 1) + 1;
    let b = u32::from_le_bytes([d[4], d[5], d[6], d[7]]) % (2u32.pow(30) - 1) + 1;
    format!("S-1-4-{a}-{b}")
}

/// SDDL 字符串 → 二进制 SID。
unsafe fn sid_from_sddl(sddl: &str) -> Res<(Vec<u8>, PSID)> {
    unsafe {
        let mut wide: Vec<u16> = OsStr::new(sddl).encode_wide().collect();
        wide.push(0);
        let mut psid: PSID = PSID::default();
        ConvertStringSidToSidW(PCWSTR(wide.as_ptr()), &mut psid)
            .map_err(|e| format!("ConvertStringSidToSidW({sddl}): {e}"))?;
        Ok((Vec::new(), psid))
    }
}

/// 被拒绝时统一映射到 126，其余原样透出。
/*
 * ★★★★★ 第 89 项：退出码语义分类已移入库（`jlc_sandbox::exit_code`）。
 *
 * 〔★★★★ 为什么移入库〕main.rs 是 bin -> `cargo test --lib` **编译不到它** ->
 * 纯逻辑**测不了**（第 86/87 项修的同一类问题）。
 *
 * 〔★★★★★ 原实现的真实缺陷〕`map_exit_code` 把用户命令的退出码**原样透出** ->
 * 用户命令 `exit 126` 会被上层当成「沙箱拒绝」-> **误判**。
 * 〔★★★ 而 `docs/permission-sandbox-design.md:2160` 声称「误判：无」—— 那条是错的。〕
 */
use jlc_sandbox::exit_code::{classify_exit, map_spawn_failure, ExitClass};

/* 兼容包装：既有的调用点按退出码判定 -> 保留这个名字。 */
fn map_exit_code(code: u32) -> u8 {
    classify_exit(code, false).code
}

#[allow(dead_code)]
unsafe fn create_restricted_token() -> Res<HANDLE> {
    unsafe {
        let mut process_token = HANDLE::default();
        OpenProcessToken(
            GetCurrentProcess(),
            TOKEN_ACCESS_MASK(TOKEN_ALL_ACCESS.0),
            &mut process_token,
        )
        .map_err(|e| format!("OpenProcessToken: {e}"))?;

        // 照 DSH sandbox-windows-acl/src/token.ts：
        //   flags = DISABLE_MAX_PRIVILEGE | WRITE_RESTRICTED（**不含 LUA_TOKEN**）
        //   restricting = [logonSid, Everyone, ...writeSids]
        //
        // logonSid 是关键：DSH 注释原话——
        //   "The restricted token needs it for WinSta0/desktop and other
        //    per-logon objects"
        // 缺了它，进程创建成功但任何外部 exe 都无法映成进程。
        let flags = DISABLE_MAX_PRIVILEGE | WRITE_RESTRICTED;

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
#[allow(dead_code)]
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

/// 把字符串转成以 NUL 结尾的 UTF-16。
///
/// 〔为什么单独一个函数〕`to_wide` 接的是 `&Path`（路径专用）。
/// SDDL 字符串不是路径，混用会让类型检查放过去但语义别扭。
fn str_to_wide(s: &str) -> Vec<u16> {
    let mut v: Vec<u16> = s.encode_utf16().collect();
    v.push(0);
    v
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

/// 只含 `FILE_DELETE_CHILD` 的掩码。
///
/// 〔为什么单独一个常量〕这条 DENY 的语义与 `FILE_WRITE_MASK` 完全不同：
/// 前者是"禁止在**这个目录下**删除子项"，后者是"允许写这个目录里的东西"。
/// 混在一起会让代码读起来像"又授了一次权"。
const FILE_DELETE_CHILD_ONLY: u32 = 0x0001_0000;

/// 把令牌降级为 **Low 完整性**（D2）。
///
/// 〔为什么需要〕
/// ACL 与完整性是**两道独立的检查**。ACL 配错时完整性还能兜住：
/// 内核会拒绝对"未标记为 Low 的对象"做写类访问。
///
/// 〔为什么必须与"标记目录为 Low"配对〕
/// Low 令牌只能写"标记为 Low 的对象"。工作区若没标 Low，
/// 降级之后**连工作区都写不了** —— 那会把功能直接弄坏。
///
/// 〔失败方向〕返回 Err，由调用方 fail-safe（不做 D2，而不是做半个）。
unsafe fn lower_token_integrity(token: HANDLE) -> Res<()> {
    unsafe {
        /*
         * 完整性标签的 SID 是 S-1-16-<rid>：
         *   4096 = Low，8192 = Medium，12288 = High，16384 = System
         * 用显式 SDDL 字符串更便于审查（一眼看出是 Low）。
         */
        let sddl = str_to_wide("S-1-16-4096");
        let mut sid_ptr: PSID = PSID(std::ptr::null_mut());
        /*
         * 〔API 差异〕ConvertStringSidToSidW 在 windows crate 里返回
         * `windows::core::Result<()>`，不是 WIN32_ERROR。
         * 所以用 is_err() 判断，不能读 .0。
         */
        if let Err(e) = ConvertStringSidToSidW(PCWSTR(sddl.as_ptr()), &mut sid_ptr) {
            return Err(format!("ConvertStringSidToSidW(S-1-16-4096) 失败: {e}"));
        }

        const SE_GROUP_INTEGRITY: u32 = 0x0000_0020;
        let label = TOKEN_MANDATORY_LABEL {
            Label: SID_AND_ATTRIBUTES {
                Sid: sid_ptr,
                Attributes: SE_GROUP_INTEGRITY,
            },
        };

        let size = std::mem::size_of::<TOKEN_MANDATORY_LABEL>() as u32;
        let result = SetTokenInformation(
            token,
            TokenIntegrityLevel,
            &label as *const _ as *const core::ffi::c_void,
            size,
        );
        let _ = LocalFree(HLOCAL(sid_ptr.0));
        result.map_err(|e| format!("SetTokenInformation(TokenIntegrityLevel) 失败: {e}"))
    }
}

/// 把一个目录标记为 Low 完整性（D2 的配套）。
///
/// 〔实现〕往目录的 **SACL** 写一条 `mandatory labellow` ACE。
///
/// 〔为什么要真的尝试而不是"预先判定做不到"〕
/// 写 SACL 通常被认为需要 `SE_SECURITY_NAME`。但**能不能**要做到实测：
/// 目录的所有者可能已有足够权限。预先判定就无法知道真相。
///
/// 返回 Err 时调用方**不降级令牌** —— 见 `maybe_apply_d2`。
unsafe fn mark_directory_low_integrity(path: &Path) -> Res<()> {
    unsafe {
        let wide = to_wide(path);

        // 构造 Low 完整性标签 SID
        let sddl = str_to_wide("S-1-16-4096");
        let mut sid_ptr: PSID = PSID(std::ptr::null_mut());
        if let Err(e) = ConvertStringSidToSidW(PCWSTR(sddl.as_ptr()), &mut sid_ptr) {
            return Err(format!("ConvertStringSidToSidW 失败: {e}"));
        }

        let trustee = TRUSTEE_W {
            pMultipleTrustee: std::ptr::null_mut(),
            MultipleTrusteeOperation:
                windows::Win32::Security::Authorization::NO_MULTIPLE_TRUSTEE,
            TrusteeForm: TRUSTEE_IS_SID,
            TrusteeType: TRUSTEE_IS_UNKNOWN,
            ptstrName: PWSTR(sid_ptr.0 as *mut u16),
        };

        let mut explicit: EXPLICIT_ACCESS_W = std::mem::zeroed();
        // 0x2 = FILE_WRITE_DATA 之类不需要 —— 完整性标签只看"能不能写"。
        // 用 GENERIC_ALL 表示"允许所有访问"（对 Low 对象来说这是"标 Low 后仍可写"）。
        explicit.grfAccessPermissions = 0x1000_0000; // GENERIC_ALL
        explicit.grfAccessMode = GRANT_ACCESS;
        // OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE —— 子项继承 Low 标签，
        // 否则工作区里新建的子目录不会被标 Low，写到那里就失败。
        explicit.grfInheritance = ACE_FLAGS(CONTAINER_INHERIT_ACE.0 | OBJECT_INHERIT_ACE.0);
        explicit.Trustee = trustee;

        let mut new_acl: *mut ACL = std::ptr::null_mut();
        let code2 = SetEntriesInAclW(
            Some(std::slice::from_ref(&explicit)),
            None,
            &mut new_acl,
        );
        if code2.0 != 0 {
            let _ = LocalFree(HLOCAL(sid_ptr.0));
            return Err(format!("SetEntriesInAclW(low label) 失败，错误码 {}", code2.0));
        }

        /*
         * LABEL_SECURITY_INFORMATION —— 目标是把这条 ACE 写进 **SACL**。
         * 这一步通常需要 SE_SECURITY_NAME；实际能不能成，由返回值决定。
         */
        let code3 = SetNamedSecurityInfoW(
            PWSTR(wide.as_ptr() as *mut u16),
            SE_FILE_OBJECT,
            LABEL_SECURITY_INFORMATION,
            None,
            None,
            None,
            Some(new_acl),
        );
        let _ = LocalFree(HLOCAL(new_acl as *mut core::ffi::c_void));
        let _ = LocalFree(HLOCAL(sid_ptr.0));
        if code3.0 != 0 {
            return Err(format!(
                "SetNamedSecurityInfoW(LABEL) 失败，错误码 {}（通常需要 SE_SECURITY_NAME）",
                code3.0
            ));
        }
        Ok(())
    }
}

/// ★ 尝试应用 D2：先标目录，成功才降级令牌。
///
/// 〔为什么必须按这个顺序〕
///   标记失败 → 降级令牌 → 工作区不可写 → 功能坏掉（比不做 D2 更糟）
///   标记成功 → 降级令牌 → 只能写标 Low 的对象 → 正确
///
/// 〔为什么允许"不做 D2"〕
/// D2 是**纵深防御**：前置探针已证明 ACL 单独就能挡住工作区外的写。
/// 拿不到 SACL 权限时不做 D2 是**可接受的降级**，不是缺陷。
/// 但必须**如实报告**（stderr 说清楚），不能静默跳过。
unsafe fn maybe_apply_d2(token: HANDLE, workspace: &Path) -> Res<()> {
    unsafe {
        /*
         * 〔为什么这段是可选的〕JLC_SB_DROP=d2 跳过它，用于对照实验。
         */
        let skip = std::env::var("JLC_SB_DROP")
            .unwrap_or_default()
            .split(',')
            .any(|s| s.trim() == "d2");
        if skip {
            eprintln!("jlc-sandbox-note: 诊断模式 —— 跳过 D2（Low 完整性）");
            return Ok(());
        }

        match mark_directory_low_integrity(workspace) {
            Ok(()) => {
                lower_token_integrity(token)
                    .map_err(|e| format!("目录已标 Low 但令牌降级失败: {e}"))?;
                eprintln!("jlc-sandbox-note: D2 已应用（工作区标 Low + 令牌降级）");
                Ok(())
            }
            Err(e) => {
                /*
                 * 〔为什么不是硬错误〕拿不到 SACL 权限是**环境限制**，
                 * 不是配置错误。降级到"不做 D2"是安全的（ACL 仍在挡）。
                 * 但要如实打出来，不能静默。
                 */
                eprintln!("jlc-sandbox-note: D2 未应用（{e}）—— 仅 ACL 生效，这是可接受的降级");
                Ok(())
            }
        }
    }
}

/// ★ D1：对父目录施加 `Everyone` 的 `DENY FILE_DELETE_CHILD`。
///
/// 〔为什么必须有这一条〕
/// Windows 的删除检查可以只看**父目录**的 `FILE_DELETE_CHILD`，
/// 而且**不需要 restricting SID 副署**。所以只靠"给 workspaceSid 授权"
/// 挡不住"用父目录权限删掉工作区外的文件"。
///
/// 施加 world DENY 之后：该目录内的删除**只能**通过显式 ACE（workspaceSid）授权。
///
/// 〔为什么用 Everyone 而不是用户 SID〕
/// 受限令牌里仍带着用户 SID。给用户 SID 做 DENY 只挡住"那一份"，
/// 而 world DENY 挡住"所有 SID 的父目录删除通道"——
/// 然后由 workspaceSid 的 ACE 单独放行工作区内部的删除。
unsafe fn deny_delete_child_for_world(path: &Path) -> Res<()> {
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

        // world SID = Everyone
        let mut everyone_buf = vec![0u8; 68];
        let mut everyone_size: u32 = everyone_buf.len() as u32;
        let psid_everyone = PSID(everyone_buf.as_mut_ptr() as *mut core::ffi::c_void);
        let sid_code = CreateWellKnownSid(
            WinWorldSid,
            None,
            psid_everyone,
            &mut everyone_size,
        );
        if let Err(e) = sid_code {
            let _ = LocalFree(HLOCAL(sd.0));
            return Err(format!("CreateWellKnownSid(WinWorldSid) 失败: {e}"));
        }

        let trustee = TRUSTEE_W {
            pMultipleTrustee: std::ptr::null_mut(),
            MultipleTrusteeOperation:
                windows::Win32::Security::Authorization::NO_MULTIPLE_TRUSTEE,
            TrusteeForm: TRUSTEE_IS_SID,
            TrusteeType: TRUSTEE_IS_UNKNOWN,
            ptstrName: PWSTR(psid_everyone.0 as *mut u16),
        };

        let mut explicit: EXPLICIT_ACCESS_W = std::mem::zeroed();
        explicit.grfAccessPermissions = FILE_DELETE_CHILD_ONLY;
        // 3 = DENY_ACCESS（与上面 protect_subdirs 用的是同一个字面值）
        explicit.grfAccessMode = ACCESS_MODE(3);
        // 不继承：这条 DENY 只作用于**这个目录**本身。
        // 〔为什么〕继承到子项没有意义 —— FILE_DELETE_CHILD 描述的是
        // "能否删除**该目录的**子项"，子项自己的删除由它自己的 ACL 管。
        explicit.grfInheritance = ACE_FLAGS(0);
        explicit.Trustee = trustee;

        let mut new_dacl: *mut ACL = std::ptr::null_mut();
        let code2 = SetEntriesInAclW(
            Some(std::slice::from_ref(&explicit)),
            Some(old_dacl),
            &mut new_dacl,
        );
        if code2.0 != 0 {
            let _ = LocalFree(HLOCAL(sd.0));
            return Err(format!("SetEntriesInAclW(DENY) 失败，错误码 {}", code2.0));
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
            return Err(format!("SetNamedSecurityInfoW(DENY) 失败，错误码 {}", code3.0));
        }
        Ok(())
    }
}

/// 从某个 `FILE_WRITE_MASK` 里去掉 `DELETE_CHILD`。
///
/// 〔为什么需要〕GRANT 里含 DELETE_CHILD 是"允许在工作区内删子项"。
/// 如果 world 上已经 DENY 了 DELETE_CHILD，那 GRANT 里的那一位就**没用** ——
/// 因为 DENY 优先于 ALLOW（Windows 访问检查：任一 DENY 命中即拒）。
///
/// 所以要让工作区内部的删除仍然可用，必须**通过 workspaceSid 的 ACE**
/// 而不是 world 的通配。这正是 DSH 说的：
/// > 使能力 ACE 的 DELETE 位成为授权根目录内唯一的删除授权来源。
///
/// 本函数不改变行为，只是把这个事实显式记下来供后续调整。
const _DELETE_CHILD_NOTE: () = ();

/// 脚本类型（由扩展名决定）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ScriptKind {
    /// 可执行映像（PE）：直接 spawn。
    Native,
    /// 批处理：需要 cmd.exe。
    Batch,
    /// PowerShell：需要 powershell.exe。
    PowerShell,
}

/// 按 PATHEXT 在 PATH 里探测一个无扩展名的程序。
///
/// 〔为什么需要〕实测：npm --version 失败（125），但 npm.cmd --version 成功。
/// 因为 argv[0] 是 "npm"（无扩展名），我的分类器看不到 PATHEXT 解析。
///
/// 〔返回什么〕
///   Some(实际路径)  —— 找到了
///   None            —— 没找到（交给 CreateProcessAsUserW 自己报错）
///
/// 〔为什么返回路径而不是只返回扩展名〕
/// 拿到路径就能直接当 lpApplicationName 用，省掉一次搜索；
/// 也便于诊断输出"实际跑的是哪个文件"。
fn probe_with_pathext(program: &str) -> Option<PathBuf> {
    let p = Path::new(program);
    /*
     * 已有扩展名 → 不用探测。
     * 〔为什么用 extension 而不是 contains(".")〕
     * 文件名里可能有点（如 node.js 目录），extension 才准确。
     */
    if p.extension().is_some() {
        return Some(p.to_path_buf());
    }

    let pathext = std::env::var("PATHEXT")
        .unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".to_string());
    let path_var = std::env::var("PATH").unwrap_or_default();

    /*
     * 〔为什么要同时看当前目录〕
     * Windows 的搜索顺序是"当前目录 → PATH"。
     * 工作区里的 npm.cmd 应该能跑。
     */
    let mut dirs: Vec<PathBuf> = Vec::new();
    if let Ok(cwd) = std::env::current_dir() {
        dirs.push(cwd);
    }
    for d in path_var.split(';') {
        if !d.trim().is_empty() {
            dirs.push(PathBuf::from(d));
        }
    }

    for ext in pathext.split(';') {
        let ext = ext.trim();
        if ext.is_empty() {
            continue;
        }
        for dir in &dirs {
            let candidate = dir.join(format!("{program}{ext}"));
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

/// 由 argv[0] 的扩展名判断脚本类型。
///
/// 〔为什么看扩展名而不是看文件内容〕
/// ① 扩展名是 Windows 的约定，where 命令给出的就是 npm.cmd
/// ② 读文件内容要处理编码、BOM、目录不可读等一堆边界情况
/// ③ 扩展名错的文件本来就跑不了（PE 加载器也会拒）
///
/// 〔为什么不搜索 PATH〕
/// CreateProcessAsUserW 自己会按 PATH 搜索（lpApplicationName 为 null 时）。
/// 我们只需要**改写**，不需要解析成绝对路径。
fn classify_script(program: &str) -> ScriptKind {
    /*
     * 〔为什么要小写比较〕Windows 路径不区分大小写，
     * 实际文件可能是 NPM.CMD。
     */
    let lower = program.to_ascii_lowercase();
    if lower.ends_with(".cmd") || lower.ends_with(".bat") {
        ScriptKind::Batch
    } else if lower.ends_with(".ps1") {
        ScriptKind::PowerShell
    } else {
        ScriptKind::Native
    }
}

/// 把一条 argv 重写成"解释器 + 脚本 + 参数"。
///
/// 〔返回什么〕可直接交给 CreateProcessAsUserW 的 argv。
///
/// 〔为什么不在这里拼命令行字符串〕
/// 拼命令行是 spawn_with_token 的职责（它需要知道引号规则）。
/// 这里只做**结构改写** —— 让两个关注点分开。
fn resolve_script_command(command: &[String]) -> Vec<String> {
    let Some(program) = command.first() else {
        return command.to_vec();
    };

    /*
     * 〔★ 关键：先按 PATHEXT 探测实际文件〕
     * 实测：npm --version 失败（argv[0] 无扩展名 → 被判 Native），
     *       npm.cmd --version 成功。
     * 所以必须探测到真实文件，才能判断"是否需要解释器"。
     */
    let probed = probe_with_pathext(program);
    let effective = match probed.as_ref() {
        Some(p) => p.to_string_lossy().to_string(),
        None => program.clone(),
    };

    match classify_script(&effective) {
        ScriptKind::Native => command.to_vec(),
        ScriptKind::Batch => {
            /*
             * 〔为什么把原始 argv 拼成一条命令行再传〕
             * cmd /c 取**一个**命令字符串。若拆成多个参数，
             * cmd 会把第一个当命令、后面的当它自己的开关。
             *
             * 实测（probe-cmd ②）用的是 cmd.exe /c "npm --version" ——
             * 即一整条字符串作为单个参数。
             */
            /*
             * 〔★★★★★ 第 88 项：`build_batch_command_line` 现在返回**完整命令行**〕
             * 旧实现返回「只有脚本那一段」-> 调用方 push 进 `[cmd, /d, /c]`。
             * 新实现内部已经拼好 `"cmd.exe" /s /c "<script>"`（照 codex）->
             * 直接包成单元素 `Vec`。
             *
             * 〔★★★ 为什么必须是**单个元素**〕
             * `CreateProcessAsUserW` 的 `lpCommandLine` 是**一整条字符串** ->
             * 我们返回 `Vec<String>` 但最后会拼成命令行 ->
             * 单元素保证「不会再被逐参数转义一次」。
             */
            let mut rewritten: Vec<String> = vec![effective.clone()];
            rewritten.extend(command.iter().skip(1).cloned());
            vec![build_batch_command_line(&rewritten)]
        }
        ScriptKind::PowerShell => {
            /*
             * -File 直接执行脚本；参数按脚本位置参数传。
             * 为什么不用 -Command：参数会被 PowerShell 解析，
             * 引号与分号的语义会变。文件名可信、参数不可信。
             */
            let mut out = vec![
                powershell_exe(),
                "-NoProfile".into(),
                "-NonInteractive".into(),
                "-File".into(),
                effective.clone(),
            ];
            out.extend(command.iter().skip(1).cloned());
            out
        }
    }
}

/// ★★★★★ 拼出给 `cmd.exe` 的一条命令行（第 88 项：改用 `/s` 方式）。
///
/// 来源：codex `cmd_script.rs:6-19`（`cmd_script_command_line`）。
///
/// 〔★★★★★ 旧实现的**真实缺陷：命令注入**〕
/// 旧实现：`command.iter().map(|p| quote(p)).join(" ")` -> 逐参数 CRT 转义再拼 ->
/// 结果交给 `cmd /d /c <string>`。
/// **问题**：cmd.exe 会**再解析一遍**这条字符串 ->
/// `& | > < % ^ ( )` 都是 cmd 的元字符 ->
/// 用户参数里的 `x & calc.exe` 会被**当成两条命令**执行。
/// 〔★★★ 而 `quote` 只保护空格/制表/引号 -> **不保护这些元字符**。〕
///
/// 〔★★★★ codex 的解法（本项照抄）〕
/// 用 **`/s`** 开关 —— codex 注释原文：
/// > The script is shell syntax. CRT argument escaping would introduce
/// > literal backslashes before its quotes. With /s, cmd strips exactly
/// > the outer pair.
///
/// 〔★★★★ 两种做法对比〕
/// · **错**（旧）：逐参数 CRT 转义再拼 -> 引号前出现**字面反斜杠** ->
///   参数里多出反斜杠；且 cmd 元字符未被保护
/// · **对**（新）：`"cmd.exe" /s /c "<整条脚本>"` -> cmd 只剥掉最外层一对引号
///
/// 〔★★★ 为什么这不引入注入〕
/// 外层是**一对引号**包住整条脚本 -> `/s` 让 cmd **只剥最外层** ->
/// 内层内容原样交给脚本解释器 -> 与 codex 完全一致的做法。
fn build_batch_command_line(command: &[String]) -> String {
    /*
     * 〔★★ 拼成 `[cmd, /c, script]` 再走库的 `cmd_script_command_line`〕
     * 这样「格式」本身也被库的测试覆盖（含 /s、含拒绝条件）。
     */
    let argv: Vec<String> = vec![
        cmd_exe(),
        "/c".to_string(),
        jlc_sandbox::win_quote::argv_to_command_line(command),
    ];

    match jlc_sandbox::win_quote::cmd_script_command_line(&argv) {
        Some(line) => line,
        /*
         * 〔★★★ 兜底：不可能走到（cmd_exe 不含引号，script 是我们拼的）〕
         * 但仍**如实返回** CRT 转义结果而不是 panic ->
         * 保持「不崩」优先。
         */
        None => jlc_sandbox::win_quote::argv_to_command_line(command),
    }
}

/// cmd.exe 的路径。
///
/// 〔为什么用 ComSpec 而不是硬编码〕
/// ComSpec 是 Windows 的标准约定；硬编码 System32 路径在
/// 精简系统或重定向环境下会失败。
fn cmd_exe() -> String {
    std::env::var("ComSpec").unwrap_or_else(|_| "cmd.exe".to_string())
}

/// powershell.exe 的路径。
///
/// 〔为什么不用 pwsh〕实测本机**没有** pwsh（只有 Windows PowerShell 5.1）。
/// 用 powershell.exe 是这台机器上唯一可靠的选择。
/// 若将来要支持 pwsh，应在 policy 里配置而不是猜。
fn powershell_exe() -> String {
    "powershell.exe".to_string()
}

// ── ★ 第 14 步：PID 树清理（§8.1.4） ─────────────────────

/// 探测本进程是否已在某个**外部** Job 里。
///
/// 〔为什么要探测〕§21.3 实测：宿主（Electron/IDE/终端）通常已把整棵
/// 进程树放进一个 Job。Windows 嵌套 Job 的规则是"内层不拥有生命周期"。
/// 所以内层 Job 的 Terminate / KILL_ON_JOB_CLOSE **返回成功但杀不掉**。
///
/// 〔为什么必须如实报告〕这是"看起来会成功"的失败 ——
/// API 全返回成功，只有观察进程是否还活着才能发现。
/// 假装有 Job 保护比明确说"已降级"更危险。
fn is_in_external_job() -> bool {
    unsafe {
        let mut in_job = windows::Win32::Foundation::BOOL::default();
        /*
         * job 传 null 表示"当前进程是否在任意 job 里"。
         * 注意：成功的进程通常总在某个 job 里（Windows 8+ 的
         * 每个进程默认被放进一个 job），所以这个探测的语义是
         * "有没有外层 job"，而不是"我们自己的 job"。
         */
        let ok = windows::Win32::System::JobObjects::IsProcessInJob(
            windows::Win32::System::Threading::GetCurrentProcess(),
            None,
            &mut in_job,
        );
        ok.is_ok() && in_job.as_bool()
    }
}

/// 枚举系统里所有 (pid, ppid)。
///
/// 〔为什么用 Toolhelp32 而不是 jobapi2〕
/// ① 不依赖 Job（Job 在嵌套场景下不可靠）
/// ② 不需要额外权限
/// ③ 能看到整棵树的父子关系，才能自底向上杀
fn snapshot_processes() -> Vec<(u32, u32)> {
    use windows::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };
    let mut out: Vec<(u32, u32)> = Vec::new();
    unsafe {
        let snap = match CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) {
            Ok(h) => h,
            Err(_) => return out,
        };
        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        if Process32FirstW(snap, &mut entry).is_ok() {
            loop {
                out.push((entry.th32ProcessID, entry.th32ParentProcessID));
                if Process32NextW(snap, &mut entry).is_err() {
                    break;
                }
            }
        }
        let _ = CloseHandle(snap);
    }
    out
}

/// 收集某个 PID 的**所有子孙** PID（不含自己），按"深的在前"排序。
///
/// 〔为什么深的在前〕先杀孙子再杀儿子：
/// 若先杀父，父可能在被杀的瞬间重建子进程（某些守护进程会），
/// 新子进程不在我们采集的快照里 —— 就漏了。
///
/// 〔为什么不递归只一遍〕用一个显式的待处理队列，避免踩爆栈；
/// 同时用 visited 防环（理论上 PID 树无环，但快照可能不一致）。
fn descendants_of(root: u32) -> Vec<u32> {
    let procs = snapshot_processes();
    let mut by_parent: std::collections::HashMap<u32, Vec<u32>> =
        std::collections::HashMap::new();
    for (pid, ppid) in procs {
        by_parent.entry(ppid).or_default().push(pid);
    }

    let mut ordered: Vec<u32> = Vec::new();
    let mut queue: Vec<u32> = vec![root];
    let mut visited: std::collections::HashSet<u32> = std::collections::HashSet::new();
    while let Some(cur) = queue.pop() {
        if !visited.insert(cur) {
            continue;
        }
        if cur != root {
            ordered.push(cur);
        }
        if let Some(children) = by_parent.get(&cur) {
            for c in children {
                queue.push(*c);
            }
        }
    }
    /*
     * 反转：DFS 收集顺序是"浅→深"，反转后是"深→浅"。
     * 这正好是我们要的杀顺序。
     */
    ordered.reverse();
    ordered
}

/// 按 PID 树杀掉 root 的所有子孙 + root 自己。
///
/// 〔返回什么〕成功杀掉的 PID 数（诊断用）。
///
/// 〔为什么不直接 taskkill /T /F〕
/// ① 沙箱里起子进程时不走 shell，路径上不一定有 taskkill
/// ② 自己枚举 PID 才能**知道杀了哪些** —— taskkill 只给你一个退出码
/// ③ 自底向上杀能减少"父重建子"的竞争窗口
fn kill_pid_tree(root: u32) -> usize {
    let targets = descendants_of(root);
    let mut killed = 0usize;
    for pid in targets.iter().copied().chain(std::iter::once(root)) {
        if pid == std::process::id() {
            continue;
        }
        unsafe {
            /*
             * PROCESS_TERMINATE = 0x0001。只要这一个权限就够了 ——
             * 请求过多权限反而更容易被拒。
             */
            let h = windows::Win32::System::Threading::OpenProcess(
                windows::Win32::System::Threading::PROCESS_TERMINATE,
                false,
                pid,
            );
            if let Ok(handle) = h {
                if windows::Win32::System::Threading::TerminateProcess(handle, 1).is_ok() {
                    killed += 1;
                }
                let _ = CloseHandle(handle);
            }
        }
    }
    killed
}

/// 给子进程装配额（§8.1.5.1 实测嵌套下有效）。
///
/// 〔为什么只装两项〕
/// 只有 `ACTIVE_PROCESS` / `PROCESS_MEMORY` 被实测证明有效。
/// `JOB_MEMORY` 与 CPU 时间**未实测** —— 不装，免得给出假保证。
///
/// 〔为什么不设 `KILL_ON_JOB_CLOSE`〕
/// 实测嵌套下无效（§21.3）。设了会给人一种"进程会被自动清理"的假象。
/// **宁可不设，也不给假保证。**
///
/// 〔一个如实记录的时间窗〕
/// 当前在 `CreateProcessAsUserW` **之后**才 Assign —— 所以进程启动到入 Job
/// 之间有一个**极短窗口**（微秒级），这期间它不受配额约束。
/// 用 `CREATE_SUSPENDED` + `ResumeThread` 可以消除这个窗口，
/// 但要改 flags 并确保 Resume 一定被调用（忘了会死锁）。
/// **当前没做，如实记在这里。**
unsafe fn apply_quota(process: HANDLE, policy: &Policy) -> Option<HANDLE> {
    unsafe {
        let want_processes = policy.max_processes;
        let want_memory = policy.max_process_memory_bytes;
        /* ★ 第 44 步：两项新配额（实测有效） */
        let want_job_memory = policy.max_job_memory_bytes;
        let want_cpu_ms = policy.max_cpu_time_ms;

        /* 全都没设 → 不建 Job（省一次系统调用） */
        if want_processes.is_none()
            && want_memory.is_none()
            && want_job_memory.is_none()
            && want_cpu_ms.is_none()
        {
            return None;
        }

        let job = match CreateJobObjectW(None, PCWSTR::null()) {
            Ok(h) => h,
            Err(e) => {
                eprintln!("jlc-sandbox-note: 配额未生效 —— CreateJobObjectW 失败: {e}");
                return None;
            }
        };

        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        let mut flags = 0u32;

        if let Some(n) = want_processes {
            /*
             * 〔为什么 n 必须 ≥ 1〕
             * `ACTIVE_PROCESS = 0` 在 Win32 里表示"不限制" ——
             * 而调用方写 0 很可能想说"一个都不许"。
             * local 侧的 validateLimits 已经拒了 0，这里双保险。
             */
            if n == 0 {
                eprintln!("jlc-sandbox-note: 配额未生效 —— max_processes=0 语义歧义（Win32 里表示不限制），已忽略");
            } else {
                flags |= JOB_OBJECT_LIMIT_ACTIVE_PROCESS.0;
                info.BasicLimitInformation.ActiveProcessLimit = n;
            }
        }

        if let Some(bytes) = want_memory {
            flags |= JOB_OBJECT_LIMIT_PROCESS_MEMORY.0;
            info.ProcessMemoryLimit = bytes as usize;
        }

        /*
         * ★ 第 44 步：整树内存上限（实测有效，见 §54.2）。
         *
         * 〔为什么必须有〕PROCESS_MEMORY 只管单个进程；
         * agent 起 20 个各 900 MB 的进程就能吃光内存。
         * JOB_MEMORY 管**整树之和**，补上这个缺口。
         */
        if let Some(bytes) = want_job_memory {
            flags |= JOB_OBJECT_LIMIT_JOB_MEMORY.0;
            info.JobMemoryLimit = bytes as usize;
        }

        /*
         * ★ 第 44 步：整树 CPU 时间上限（实测有效，见 §54.3）。
         *
         * 〔为什么用 PerJobUserTimeLimit 而不是 PerProcessUserTimeLimit〕
         * 整树更符合"这条命令能用多少 CPU"的语义；
         * 按进程算的话，起 N 个进程就变成 N 倍预算。
         *
         * 〔单位换算〕Win32 用 100ns 单位；policy 给的是毫秒。
         * ms × 10_000 = 100ns。
         */
        if let Some(ms) = want_cpu_ms {
            flags |= JOB_OBJECT_LIMIT_JOB_TIME.0;
            info.BasicLimitInformation.PerJobUserTimeLimit = (ms as i64) * 10_000;
        }

        if flags == 0 {
            let _ = CloseHandle(job);
            return None;
        }

        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT(flags);

        let set = SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            &info as *const _ as *const std::ffi::c_void,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        );
        if set.is_err() {
            let e = windows::Win32::Foundation::GetLastError();
            eprintln!("jlc-sandbox-note: 配额未生效 —— SetInformationJobObject 失败: {}", e.0);
            let _ = CloseHandle(job);
            return None;
        }

        /*
         * AssignProcessToJobObject。
         *
         * 〔为什么可能失败〕
         * 若本进程已在外部 Job 里，Windows 8+ **允许**嵌套 assign。
         * 但某些 Job 配置会禁止嵌套 —— 那就会失败。
         * 失败时报 note，不阻断命令。
         */
        if let Err(e) = AssignProcessToJobObject(job, process) {
            eprintln!("jlc-sandbox-note: 配额未生效 —— AssignProcessToJobObject 失败: {e}");
            let _ = CloseHandle(job);
            return None;
        }

        /*
         * 〔为什么打这个 note〕
         * 让调用方能确认"配额真的装上了"。
         * 没有这条，"配额没装"与"配额装了但没生效"无法区分。
         */
        let mut desc = String::new();
        if let Some(n) = want_processes {
            desc.push_str(&format!("processes<={n}"));
        }
        if let Some(b) = want_memory {
            if !desc.is_empty() {
                desc.push_str(", ");
            }
            desc.push_str(&format!("memory<={} MiB", b / 1048576));
        }
        /* ★ 第 44 步：新增两项也进 note（可观测性） */
        if let Some(b) = want_job_memory {
            if !desc.is_empty() {
                desc.push_str(", ");
            }
            desc.push_str(&format!("job-memory<={} MiB", b / 1048576));
        }
        if let Some(ms) = want_cpu_ms {
            if !desc.is_empty() {
                desc.push_str(", ");
            }
            desc.push_str(&format!("cpu<={} ms", ms));
        }
        eprintln!("jlc-sandbox-note: 配额已装 —— {desc}");

        Some(job)
    }
}

unsafe fn spawn_with_token(token: HANDLE, command: &[String], policy: &Policy) -> Res<u32> {
    unsafe {
        /*
         * ★ 先解析脚本类型 —— .cmd/.bat/.ps1 必须由解释器执行。
         * 见 classify_script / resolve_script_command 的注释。
         */
        let resolved = resolve_script_command(command);

        // Windows 只接受单一命令行，参数要自己拼
        let cmdline = resolved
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

        /*
         * ★ 第 33 步：给这个子进程装配额。
         *
         * 〔依据〕§8.1.5.1 实测：嵌套 Job 下 ACTIVE_PROCESS 与
         * PROCESS_MEMORY **仍然有效**（与 KILL_ON_JOB_CLOSE 不同）。
         *
         * 〔为什么建独立 Job 而不是复用外层的〕
         * 我们看不到外层 Job 的句柄 —— 它属于调用方（serve / DSH）。
         * 建内层 Job 只为配额；生命周期仍靠 PID 树。
         *
         * 〔为什么不设 KILL_ON_JOB_CLOSE〕
         * 实测嵌套下无效（§21.3）。设了会给人一种"进程会被自动清理"的假象 ——
         * 而实际不会。**宁可不设，也不给假保证。**
         */
        let job = apply_quota(pi.hProcess, policy);

        WaitForSingleObject(pi.hProcess, INFINITE);
        let mut code: u32 = 0;
        GetExitCodeProcess(pi.hProcess, &mut code).map_err(|e| format!("GetExitCodeProcess: {e}"))?;

        /*
         * ★ 第 14 步 ②：按 PID 树清理残留进程。
         *
         * 〔为什么必须做〕agent 可能跑 `node server.js &` ——
         * 命令"成功"返回，但 server.js 还在跑，继承了受限令牌却不再受管控。
         *
         * 〔为什么不用 Job〕§21.3 实测嵌套下无效。
         *
         * 〔为什么在 spawn_with_token 里做而不是在 run() 里〕
         * 这里能拿到 pi.dwProcessId —— 那是**实际被 spawn 的进程**，
         * 不是我们自己的 PID。放到 run() 里就拿不到了。
         *
         * 〔为什么先杀孙子再杀父〕见 descendants_of 的注释。
         */
        /*
         * ★ 第 33 步：Job 句柄在这里关。
         *
         * 〔为什么在 PID 树清理之前关〕
         * PID 树清理不依赖 Job。而且关掉句柄后 Job 会被销毁 ——
         * 若将来加了 KILL_ON_JOB_CLOSE，那会**杀掉进程树**，
         * 与 PID 树清理重复但无害。
         */
        if let Some(h) = job {
            let _ = CloseHandle(h);
        }

        let command_pid = pi.dwProcessId;
        let killed = kill_pid_tree(command_pid);
        if killed > 0 {
            eprintln!("jlc-sandbox-note: 清理了 {killed} 个残留进程（PID 树兜底）");
        }

        let _ = CloseHandle(pi.hThread);
        let _ = CloseHandle(pi.hProcess);
        Ok(code)
    }
}

/// 给命令行参数加引号（Windows 需要）。
/// ★★★★★ 给单个参数加引号（CRT / `CommandLineToArgvW` 规则）。
///
/// 〔★★★★★ 第 88 项：改为委托库函数（原来这里是**有缺陷的实现**）〕
/// 旧实现：
/// ```rust
/// if !s.contains(' ') && !s.contains('\t') && !s.contains('"') { return s.to_string(); }
/// format!("\"{}\"", s.replace('"', "\\\""))
/// ```
/// 〔★★★★ 四个真实缺陷〕
/// 1. **空串不加引号** -> 空参数在命令行里消失 -> 后续参数整体前移
/// 2. **`\n` / `\r` 不加引号** -> 裸换行被 CRT 当分隔符 -> 一个参数被拆成两个
/// 3. **引号前的反斜杠不加倍** -> `a\"b` 解析成 `a"b` -> 引号进到参数里
/// 4. **结尾反斜杠不加倍** -> 收尾引号被转义 -> **参数不闭合，后续全乱**
///
/// 〔★★★ 修复〕委托 [`jlc_sandbox::win_quote::quote_windows_arg`]（照 codex
/// `winutil.rs:76-112` 逐行实现，有 23 个测试）。
fn quote(s: &str) -> String {
    jlc_sandbox::win_quote::quote_windows_arg(s)
}

// 未使用的导入：TOKEN_INFORMATION_CLASS 用于类型说明
#[allow(dead_code)]
fn _unused(_: TOKEN_INFORMATION_CLASS) {}
