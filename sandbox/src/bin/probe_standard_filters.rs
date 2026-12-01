//! 探针：`ignore::WalkBuilder` 的 `standard_filters` 到底影响什么？
//!
//! 〔为什么需要〕
//! A6 的破坏验证场景①（把 standard_filters 从 false 改成 true）**没有被任何测试抓到**。
//! 说明我对其行为的理解可能有误 —— 必须先实测，不能猜。
//!
//! 测法：同一个目录树，用两种配置遍历，比对结果。

use ignore::WalkBuilder;
use std::path::PathBuf;

fn collect(root: &PathBuf, standard: bool, follow: bool) -> Vec<String> {
    let mut out = Vec::new();
    let walker = WalkBuilder::new(root)
        .standard_filters(standard)
        .follow_links(follow)
        .build();
    for e in walker.flatten() {
        if e.depth() == 0 {
            continue;
        }
        if let Some(name) = e.file_name().to_str() {
            out.push(name.to_string());
        }
    }
    out.sort();
    out
}

fn main() -> std::process::ExitCode {
    let base = std::env::temp_dir().join(format!("jlc-sf-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&base);
    std::fs::create_dir_all(&base).unwrap();

    // 造一棵测试树
    std::fs::write(base.join(".ignore"), "*.log\n").unwrap();
    std::fs::write(base.join(".gitignore"), "*.tmp\n").unwrap();
    std::fs::create_dir_all(base.join(".git")).unwrap(); // 让 git_ignore 生效
    std::fs::write(base.join("normal.txt"), "x").unwrap();
    std::fs::write(base.join("secret.env"), "x").unwrap();
    std::fs::write(base.join(".hidden.env"), "x").unwrap();
    std::fs::write(base.join("skip.log"), "x").unwrap();   // 被 .ignore
    std::fs::write(base.join("skip.tmp"), "x").unwrap();   // 被 .gitignore

    println!("=== 探针：standard_filters 的实际影响 ===\n");
    println!("测试树内容：");
    println!("  .ignore          (内容: *.log)");
    println!("  .gitignore       (内容: *.tmp)");
    println!("  .git/            (目录，让 git_ignore 生效)");
    println!("  normal.txt");
    println!("  secret.env");
    println!("  .hidden.env      ← 隐藏文件");
    println!("  skip.log         ← 被 .ignore 匹配");
    println!("  skip.tmp         ← 被 .gitignore 匹配");
    println!();

    let a = collect(&base, false, false);
    println!("[standard_filters(false)] {} 项:", a.len());
    for x in &a {
        println!("    {x}");
    }
    println!();

    let b = collect(&base, true, false);
    println!("[standard_filters(true)] {} 项:", b.len());
    for x in &b {
        println!("    {x}");
    }
    println!();

    let missing: Vec<&String> = a.iter().filter(|x| !b.contains(x)).collect();
    println!("[差异] true 比 false 少了 {} 项:", missing.len());
    for x in &missing {
        println!("    少了: {x}");
    }

    println!();
    println!("=== 判读 ===");
    if missing.is_empty() {
        println!("**两者结果相同** —— standard_filters(true) 在本测试树上没有影响。");
        println!("可能原因：");
        println!("  · ignore crate 需要特定条件才生效（如 .git 目录结构完整）");
        println!("  · hidden(yes) 只跳过 `.` 开头的**文件**，但 `.ignore`/`.gitignore` 被特殊处理");
        println!("  · 我们的临时目录不在 git 仓库内，git_ignore 不生效");
        println!();
        println!("→ 这意味着：**standard_filters 的差异难以在单元测试里稳定复现**。");
        println!("→ 设计上仍应显式设 false（语义明确），但不能靠破坏验证证明它被测试保护。");
    } else {
        println!("找到了差异 —— 可以用这些差异写测试：");
        for x in &missing {
            println!("    {x}");
        }
    }

    let _ = std::fs::remove_dir_all(&base);
    std::process::ExitCode::SUCCESS
}
