//! 探针：目录占位是否会阻止同名文件创建？
//!
//! 〔为什么必须测〕
//! codex 的 `apply_deny_read_acls` 对不存在的 deny-read 路径一律 `create_dir_all`
//! （deny_read_acl.rs:76-80）。
//!
//! 若 denyRead 含 `**/.env`，codex 会在每个匹配位置建出名为 `.env` 的**目录**。
//! 问题是：这之后用户还能创建 `.env` **文件**吗？
//!
//! 若能 → 无害。
//! 若不能 → **codex 会破坏用户工作区**，我们必须按目标类型物化。

use std::path::PathBuf;

fn main() -> std::process::ExitCode {
    println!("=== 目录占位 vs 同名文件 ===\n");

    let base = std::env::temp_dir().join(format!("materialize-probe-{}", std::process::id()));
    std::fs::create_dir_all(&base).ok();

    /* ── 场景 1：先建目录 .env，再试建文件 .env ── */
    let as_dir: PathBuf = base.join(".env");
    std::fs::create_dir(&as_dir).expect("建目录 .env");
    println!("[1] 已创建目录: {}", as_dir.display());
    println!("    是否目录: {}", as_dir.is_dir());

    let write_as_file = std::fs::write(&as_dir, "SECRET=x");
    match &write_as_file {
        Ok(()) => println!("    ✗ 意外：写文件成功了（说明它是文件不是目录？）"),
        Err(e) => {
            println!("    ✓ 写文件失败（预期）: {}", e);
            println!("      错误类型: {:?}", e.kind());
            println!("      原始错误码: {:?}", e.raw_os_error());
        }
    }

    /* ── 场景 2：用 std::fs::File::create 试（与 node 的 writeFileSync 更接近） ── */
    let create_file = std::fs::File::create(&as_dir);
    match &create_file {
        Ok(_) => println!("    ✗ File::create 成功"),
        Err(e) => println!("    ✓ File::create 失败: {} (code={:?})", e, e.raw_os_error()),
    }

    /* ── 场景 3：对照 —— 先建文件，再试建目录 ── */
    let as_file: PathBuf = base.join("config.json");
    std::fs::write(&as_file, "{}").expect("建文件 config.json");
    println!("\n[2] 已创建文件: {}", as_file.display());
    let mkdir_as_file = std::fs::create_dir(&as_file);
    match &mkdir_as_file {
        Ok(()) => println!("    ✗ 意外：建目录成功了"),
        Err(e) => println!("    ✓ 建目录失败（预期）: {} (code={:?})", e, e.raw_os_error()),
    }

    /* ── 场景 4：确认目录是否为空、可否删 ── */
    println!("\n[3] 清理检查");
    println!("    .env 目录为空: {:?}", std::fs::read_dir(&as_dir).map(|d| d.count()));
    let rm = std::fs::remove_dir(&as_dir);
    println!("    删除 .env 目录: {:?}", rm.is_ok());

    std::fs::remove_dir_all(&base).ok();

    /* ── 判读 ── */
    println!("\n=== 判读 ===");
    let blocked = write_as_file.is_err();
    if blocked {
        println!("**目录占位会阻止同名文件创建。**");
        println!("→ codex 的 `create_dir_all` 对文件型 deny-read 目标是**破坏性的**：");
        println!("   一个 `denyRead: [\"**/.env\"]` 会让工作区里每个 .env 位置变成目录。");
        println!("→ **我们必须按目标类型物化：文件型建空文件，目录型建目录。**");
    } else {
        println!("目录占位不阻止文件创建（或 Windows 允许共存）。");
        println!("→ codex 的做法无害，可以照抄。");
    }

    std::process::ExitCode::SUCCESS
}
