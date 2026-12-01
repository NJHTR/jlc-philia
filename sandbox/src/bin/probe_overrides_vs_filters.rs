//! 探针二：`overrides` 是否掩盖 `standard_filters` 的差异？
//!
//! 〔为什么需要〕
//! 探针一证明 standard_filters(true) 会少 6 项。
//! 但 A6 的破坏验证场景①（改成 true）**没有让任何测试失败**。
//!
//! 差异在哪？A6 用了 `.overrides(filter)`，探针一没用。
//! **→ 怀疑 overrides 掩盖了 standard_filters 的影响。**
//!
//! 这是必须实测的，因为它决定：
//!   · A6 的 standard_filters(false) 是不是真的必要
//!   · 该不该为它写测试（如果被 overrides 掩盖，测试测不出差异）

use ignore::overrides::OverrideBuilder;
use ignore::WalkBuilder;
use std::path::PathBuf;

fn collect_with_overrides(
    root: &PathBuf,
    standard: bool,
    glob: &str,
) -> Vec<String> {
    let mut filter = OverrideBuilder::new(root);
    filter.allow_unclosed_class(true);
    filter.case_insensitive(true).unwrap();
    filter.add(glob).unwrap();
    let filter = filter.build().unwrap();

    let mut out = Vec::new();
    let walker = WalkBuilder::new(root)
        .standard_filters(standard)
        .follow_links(false)
        .overrides(filter)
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
    let base = std::env::temp_dir().join(format!("jlc-sf2-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&base);
    std::fs::create_dir_all(&base).unwrap();

    std::fs::write(base.join(".ignore"), "*.log\n").unwrap();
    std::fs::create_dir_all(base.join(".git")).unwrap();
    std::fs::write(base.join("visible.env"), "x").unwrap();
    std::fs::write(base.join(".hidden.env"), "x").unwrap();
    std::fs::write(base.join("secret.log"), "x").unwrap(); // 被 .ignore，但扩展名是 .log

    println!("=== 探针二：overrides 是否掩盖 standard_filters ===\n");
    println!("测试树：");
    println!("  .ignore       (内容: *.log)");
    println!("  .git/");
    println!("  visible.env");
    println!("  .hidden.env   ← 隐藏文件，扩展名 .env");
    println!("  secret.log    ← 被 .ignore 匹配，扩展名 .log");
    println!();
    println!("glob = \"**/*.env\"");
    println!();

    let a = collect_with_overrides(&base, false, "**/*.env");
    println!("[standard_filters(false) + overrides] {} 项: {:?}", a.len(), a);

    let b = collect_with_overrides(&base, true, "**/*.env");
    println!("[standard_filters(true)  + overrides] {} 项: {:?}", b.len(), b);

    let missing: Vec<&String> = a.iter().filter(|x| !b.contains(x)).collect();
    println!();
    println!("[差异] true 比 false 少了 {} 项: {:?}", missing.len(), missing);

    println!();
    println!("=== 判读 ===");
    if missing.is_empty() {
        println!("**overrides 完全掩盖了 standard_filters 的差异。**");
        println!("→ 在 A6 的实际用法里，`.env` 这类文件即使被 .ignore/隐藏规则命中，");
        println!("  也会因 overrides 的 allow 规则被保留。");
        println!("→ 结论：`standard_filters(false)` 在 A6 里**不是**安全关键属性，");
        println!("  破坏验证抓不到它是**正常的**（不是测试缺口）。");
        println!("→ 但我们仍应显式设 false（语义明确、防止将来去掉 overrides 时行为漂移）。");
    } else {
        println!("overrides 没有完全掩盖 —— 差异: {:?}", missing);
        println!("→ 应该为这些差异写测试，让破坏验证能抓到。");
    }

    let _ = std::fs::remove_dir_all(&base);
    std::process::ExitCode::SUCCESS
}
