//! 探针：给 Rust `Policy` 加字段后，旧 policy.json 还能用吗？
//!
//! 〔为什么必须测〕
//! Y3 要给 `Policy` 加 `network_access` / `network_enforcement` 等字段。
//! serde 的 `#[serde(default)]` 理论上让旧 JSON 仍能解析，
//! 但**必须实测**：
//!   ① 旧 JSON（无新字段）能否被解析
//!   ② 解析出的默认值是否是"安全方向"（网络拒绝）
//!   ③ 命令能否正常跑
//!
//! 这个探针**不依赖改代码** —— 它用一个带 `#[serde(default)]` 的最小结构
//! 验证 serde 的行为。

use serde::Deserialize;

/*
 * 〔模拟加字段后的 Policy〕
 * 现有 8 个字段 + 新增的 network 系列。
 * 全部新字段带 #[serde(default)]。
 */
#[derive(Deserialize, Debug)]
struct PolicyV2 {
    workspace: String,
    #[serde(default = "default_write_scope")]
    write_scope: String,
    #[serde(default)]
    temp_dir: Option<String>,
    #[serde(default)]
    protect_subdirs: Vec<String>,
    #[serde(default)]
    max_processes: Option<u32>,
    #[serde(default)]
    max_process_memory_bytes: Option<u64>,
    #[serde(default)]
    max_job_memory_bytes: Option<u64>,
    #[serde(default)]
    max_cpu_time_ms: Option<u64>,

    /* ★ 新增：网络 */
    #[serde(default)]
    network_access: bool,
    #[serde(default)]
    network_enforcement: Option<String>,
    #[serde(default)]
    network_allow_hosts: Vec<String>,
    #[serde(default)]
    network_proxy_restricting_sid: Option<String>,
}

fn default_write_scope() -> String {
    "workspace".to_string()
}

fn main() -> std::process::ExitCode {
    println!("=== 探针：加字段后的向后兼容 ===\n");

    /* ── 用例 1：旧格式（完全没有 network 字段） ── */
    let old_json = r#"{"workspace":"C:\\ws","write_scope":"workspace"}"#;
    println!("[1] 旧格式（无 network 字段）");
    println!("    {}", old_json);
    match serde_json::from_str::<PolicyV2>(old_json) {
        Ok(p) => {
            println!("    ✓ 解析成功");
            println!("      workspace           = {:?}", p.workspace);
            println!("      write_scope         = {:?}", p.write_scope);
            println!("      ★ network_access     = {} （应为 false = 拒绝网络）", p.network_access);
            println!("      network_enforcement = {:?}", p.network_enforcement);
            println!("      network_allow_hosts = {:?}", p.network_allow_hosts);
        }
        Err(e) => {
            println!("    ✗ 解析失败: {e}");
            println!("    → 向后兼容破了，不能这样加字段");
            return std::process::ExitCode::from(1);
        }
    }

    /* ── 用例 2：只给了 write_scope ── */
    let minimal = r#"{"workspace":"C:\\ws"}"#;
    println!("\n[2] 最小格式（只有 workspace）");
    match serde_json::from_str::<PolicyV2>(minimal) {
        Ok(p) => println!(
            "    ✓ 解析成功，write_scope={:?} network_access={}",
            p.write_scope, p.network_access
        ),
        Err(e) => println!("    ✗ 解析失败: {e}"),
    }

    /* ── 用例 3：新格式（显式给 network） ── */
    let new_json = r#"{"workspace":"C:\\ws","write_scope":"workspace","network_access":true,"network_enforcement":"none"}"#;
    println!("\n[3] 新格式（显式 network_access=true）");
    match serde_json::from_str::<PolicyV2>(new_json) {
        Ok(p) => println!(
            "    ✓ 解析成功，network_access={} network_enforcement={:?}",
            p.network_access, p.network_enforcement
        ),
        Err(e) => println!("    ✗ 解析失败: {e}"),
    }

    /* ── 用例 4：未知字段（前向兼容 —— 旧 exe 遇新 JSON） ── */
    let future_json = r#"{"workspace":"C:\\ws","write_scope":"workspace","some_future_field":123}"#;
    println!("\n[4] 含未知字段（模拟旧 exe 遇新 JSON）");
    println!("    {}", future_json);
    match serde_json::from_str::<PolicyV2>(future_json) {
        Ok(_) => println!("    ✓ serde 默认忽略未知字段 —— 前向兼容成立"),
        Err(e) => println!("    ✗ 解析失败: {e}"),
    }

    println!("\n=== 判读 ===");
    println!("若 [1][2] 都成功且 network_access=false → **加字段是安全的向后兼容变更**");
    println!("若 [4] 成功 → 前向兼容也成立（旧 exe 不会被新 JSON 弄挂）");
    println!();
    println!("〔关键安全语义〕");
    println!("旧 policy 没有 network 字段 → 默认 false → **网络被拒**。");
    println!("那是**更严**的方向 —— 安全的默认。");

    std::process::ExitCode::SUCCESS
}
