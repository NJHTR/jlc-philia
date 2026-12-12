//! jlc-sandbox 库入口。
//!
//! 〔为什么需要 lib target〕
//! 集成测试（tests/*.rs）只能引用 lib crate，不能引用 bin crate。
//! 而 A10 等能力的核心断言必须用集成测试验证（需要真实创建 junction）。
//!
//! 〔为什么只暴露 no_reparse〕
//! 先只暴露已经实现并有集成测试的模块；其它模块逐步迁入，
//! 避免一次性大改动导致 main.rs 语法错乱。

pub mod no_reparse;
pub mod owner_check;
pub mod root_guard;
pub mod deny_read_glob;
pub mod acl_mutex;
pub mod accounts;
pub mod accounts_win;
pub mod desktop;
pub mod console;
pub mod dpapi_store;
pub mod setup_marker;
pub mod deny_read_state;
pub mod acl_grant;
pub mod deny_ace;
pub mod acl_win;
// ★★★★★ 第 86 项：从 bin 移入 lib —— 原先是 `mod acl_repair;`（只属于 CLI），
// 781 行**零单测**，1170 个库测试完全覆盖不到它。移入 lib 后其测试可被
// `cargo test --lib` 执行。
pub mod acl_repair;
// ★★★★★ 第 87 项：同样从 bin 移入 lib —— 原先 `mod recon;`（194 行**零单测**）。
// 〔★★ 注意：main.rs 里有一条**过时的注释**说「A10：模块在 lib.rs 里，
//    bin 通过 use 引用，避免编译两份」—— 但当时 recon **并不**在 lib.rs 里。
//    本项才真正把它放进 lib，那条注释才成立。〕
pub mod recon;
// ★★★★★ 第 88 项：Windows 命令行引号（CRT 规则 + cmd /s 规则）。
// 来源：codex winutil.rs:76-112 + cmd_script.rs:6-19。
pub mod win_quote;
// ★★★★★ 第 89 项：退出码语义分类（修「用户命令 exit 126 被误判成沙箱拒绝」）。
pub mod exit_code;
// ★★★★★ 第 95 项：进程树的纯逻辑（图遍历）+ 脚本类型判断。
// 〔★★★ 原来在 main.rs（bin）-> 纯逻辑测不了。〕
pub mod process_tree;
// ★★★★★ 第 96 项：路径派生写 SID（S-1-4-a-b）+ UTF-16 转换。
// 〔★★★ 原来在 main.rs（bin）-> 纯逻辑测不了；SID 派生决定权限隔离正确性。〕
pub mod write_sid;
pub mod hide_users;
pub mod hide_users_win;
pub mod logon;
pub mod retained_logons;
pub mod uninstall;
pub mod user_query;
pub mod sandbox_gate;
pub mod setup_helper;
pub mod setup_helper_win;
pub mod setup_error;
pub mod helper_materialization;
pub mod command_runner;
pub mod ipc_framed;
pub mod ipc_pipe;
pub mod sandbox_policy;
pub mod network_policy;
pub mod wfp;
pub mod wfp_persistent;
pub mod wfp_backend;
