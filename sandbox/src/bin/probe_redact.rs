//! 探针：错误信息脱敏的两种实现对比
//!
//! 〔为什么必须测〕
//! S4 的设计取舍是「按路径段切脱敏」而不是「字符串替换」。
//! 理由是：字符串替换会把 `C:\Users\NJHTR2` 误替换成 `C:\Users\<user>2`。
//!
//! **这是必须实测验证的推断。**
//!
//! 同时验证 codex 的 `redact_username_segments` 逻辑是否真的正确。

/// codex 的实现（setup_error.rs:229-268）的精简复刻
fn redact_by_segments(value: &str, usernames: &[&str]) -> String {
    if usernames.is_empty() {
        return value.to_string();
    }

    let mut segments: Vec<String> = Vec::new();
    let mut separators: Vec<char> = Vec::new();
    let mut current = String::new();

    for ch in value.chars() {
        if ch == '\\' || ch == '/' {
            segments.push(std::mem::take(&mut current));
            separators.push(ch);
        } else {
            current.push(ch);
        }
    }
    segments.push(current);

    for segment in &mut segments {
        let matches = usernames
            .iter()
            .any(|name| segment.eq_ignore_ascii_case(name));
        if matches {
            *segment = "<user>".to_string();
        }
    }

    /* 重新拼回 */
    let mut out = String::new();
    for (i, seg) in segments.iter().enumerate() {
        out.push_str(seg);
        if i < separators.len() {
            out.push(separators[i]);
        }
    }
    out
}

/// 朴素实现：字符串替换（错误示范）
fn redact_naive(value: &str, usernames: &[&str]) -> String {
    let mut out = value.to_string();
    for name in usernames {
        out = out.replace(name, "<user>");
    }
    out
}

fn main() -> std::process::ExitCode {
    println!("=== 探针：脱敏的两种实现 ===\n");

    let username = "NJHTR";
    let names = [username];

    /* ── 用例设计：覆盖各种边界 ── */
    let cases: Vec<(&str, &str)> = vec![
        /* ① 正常情况：用户名正好是完整段 */
        (
            r"C:\Users\NJHTR\.jlc\.sandbox\setup_error.json",
            "正常路径",
        ),
        /* ② ★ 关键：有另一个用户以它开头（NJHTR2） */
        (
            r"C:\Users\NJHTR2\.jlc\setup_error.json",
            "★ 用户名是别的前缀",
        ),
        /* ③ 用户名出现在文件名里，不是段 */
        (
            r"C:\logs\NJHTR-backup.txt",
            "用户名在文件名开头",
        ),
        /* ④ 用户名是小写（Windows 大小写不敏感） */
        (
            r"c:\users\njhtr\.jlc",
            "全小写",
        ),
        /* ⑤ 用户名出现多次 */
        (
            r"C:\Users\NJHTR\NJHTR\file.txt",
            "重复出现",
        ),
        /* ⑥ 正斜杠（可能出现在日志里） */
        (
            "C:/Users/NJHTR/file.txt",
            "正斜杠",
        ),
        /* ⑦ 用户名不在路径里（不该被改） */
        (
            r"C:\Windows\System32\config",
            "不含用户名",
        ),
        /* ⑧ 用户名的子串出现在段中间 */
        (
            r"C:\data\myNJHTRdata\x.txt",
            "用户名是段的一部分",
        ),
    ];

    println!("用户名 = {username:?}\n");

    let mut naive_broken = 0;
    let mut seg_broken = 0;

    for (input, label) in &cases {
        let naive = redact_naive(input, &names);
        let seg = redact_by_segments(input, &names);

        println!("[{label}]");
        println!("    输入   : {input}");
        println!("    朴素替换: {naive}");
        println!("    按段切  : {seg}");
        if naive != *input {
            println!("      → 朴素实现**改动**了内容");
        }
        if seg != *input {
            println!("      → 按段实现**改动**了内容");
        }
        println!();

        /* 判读：哪些用例的朴素实现是错的 */
        /* 用例②③⑤⑧ 中，用户名不是**完整段** → 不该被替换 */
        let username_is_full_segment = input
            .split(['\\', '/'])
            .any(|s| s.eq_ignore_ascii_case(username));

        if !username_is_full_segment && naive != *input {
            naive_broken += 1;
        }
        if !username_is_full_segment && seg != *input {
            seg_broken += 1;
        }
    }

    println!("=== 判读 ===");
    println!("朴素实现误替换次数: {naive_broken}");
    println!("按段切误替换次数  : {seg_broken}");
    println!();

    if naive_broken > 0 && seg_broken == 0 {
        println!("**证实：按路径段切是正确做法，朴素替换会误伤。**");
        println!("→ S4 的设计取舍成立（有实测依据）。");
    } else if naive_broken == 0 && seg_broken == 0 {
        println!("两者都对 —— 本组用例没有暴露差异。");
    } else {
        println!("按段切也有误伤 —— 需进一步分析。");
    }

    println!();
    println!("〔补充：codex 的大小写处理〕");
    let lower = redact_by_segments(r"c:\users\njhtr\.jlc", &names);
    println!("    小写输入 → {lower}");
    println!("    是否脱敏成功: {}", lower.contains("<user>"));

    std::process::ExitCode::SUCCESS
}
