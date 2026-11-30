//! 验证：「必须绝对路径」检查是否冗余？
//!
//! 〔为什么写这个〕
//! 破坏验证发现：去掉 `if !path.is_absolute()` 后测试仍通过。
//! 可能原因：
//!   ① 测试太弱（用例不够）
//!   ② 该检查**冗余** —— 后面「必须有本地盘符」已经蕴含绝对路径
//!
//! 必须查清是哪种，不能猜。

fn main() {
    use std::path::Path;

    println!("=== 「必须绝对路径」检查是否冗余？ ===\n");

    /*
     * 第一个检查：path.is_absolute()
     * 第二个检查：components().next() 必须是 Prefix(Disk) 或 Prefix(VerbatimDisk)
     *
     * 〔关键问题〕
     * 存在「is_absolute() == false 但 components().next() 是 Prefix(Disk)」的路径吗？
     * 若不存在 → 第一个检查冗余（第二个会拒掉所有非绝对路径）。
     */

    let cases = [
        ("foo\\bar", "相对路径"),
        ("foo", "单段相对"),
        (".\\foo", "当前目录相对"),
        ("..\\foo", "父目录相对"),
        ("C:\\data", "绝对盘符"),
        ("C:\\", "盘符根"),
        ("C:data", "盘符相对（特殊！）"),
        ("\\\\?\\C:\\data", "VerbatimDisk"),
        ("\\\\server\\share", "UNC"),
        ("\\\\?\\UNC\\server\\share", "VerbatimUNC"),
        ("\\\\.\\pipe\\x", "设备命名空间"),
        ("", "空路径"),
    ];

    println!("{:<24} {:<12} {:<28} {:<10}", "路径", "is_absolute", "首个组件", "盘符检查会拒？");
    println!("{}", "-".repeat(80));

    let mut counterexample = Vec::new();

    for (s, label) in cases {
        let p = Path::new(s);
        let is_abs = p.is_absolute();
        let first = p.components().next();
        let first_desc = match &first {
            Some(std::path::Component::Prefix(pre)) => format!("Prefix({:?})", pre.kind()),
            Some(std::path::Component::RootDir) => "RootDir".to_string(),
            Some(std::path::Component::CurDir) => "CurDir".to_string(),
            Some(std::path::Component::ParentDir) => "ParentDir".to_string(),
            Some(std::path::Component::Normal(_)) => "Normal".to_string(),
            None => "(none)".to_string(),
        };

        /* 盘符检查会不会拒掉它？ */
        let would_reject = !matches!(
            first,
            Some(std::path::Component::Prefix(p))
                if matches!(p.kind(), std::path::Prefix::Disk(_) | std::path::Prefix::VerbatimDisk(_))
        );

        println!("{:<24} {:<12} {:<28} {:<10}", format!("{:?}", s), is_abs, first_desc, would_reject);

        /* 找反例：非绝对 但 盘符检查通过 */
        if !is_abs && !would_reject {
            counterexample.push((s, label));
        }
    }

    println!("\n=== 判读 ===");
    if counterexample.is_empty() {
        println!("**没有反例。**");
        println!("→ 「is_absolute() == false」时的路径，其首个组件**永远不是** Prefix(Disk|VerbatimDisk)");
        println!("→ 所以「必须有本地盘符」这个检查**已经覆盖了**「必须是绝对路径」");
        println!("→ `if !path.is_absolute()` 是**冗余**的（但对可读性/错误信息有帮助，保留无害）");
    } else {
        println!("**找到反例：** {:?}", counterexample);
        println!("→ 两个检查**不冗余**，第一个是必需的");
        println!("→ 需要为这些路径补测试");
    }

    println!("\n〔重要：`C:data` 这个特殊情况〕");
    let p = Path::new("C:data");
    println!("  Path::new(\"C:data\").is_absolute() = {}", p.is_absolute());
    println!("  components().next() = {:?}", p.components().next().map(|c| format!("{c:?}")));
    println!("  〔说明〕\"C:data\" 是「盘符相对路径」—— 相对 C: 盘的当前目录。");
    println!("  它 is_absolute() == false，但首个组件**是** Prefix(Disk)。");
    println!("  → **如果不先检查 is_absolute，这个路径会通过盘符检查！**");
    println!("  → 但后续的 RootDir 检查（for 循环里）会不会拒掉它？");
    let comps: Vec<_> = p.components().collect();
    println!("  完整 components = {:?}", comps.iter().map(|c| format!("{c:?}")).collect::<Vec<_>>());
    println!("  → 没有 RootDir 组件 → 循环里不会因为 RootDir 报错，但也不会报错！");
    println!("  → **这意味着 `C:data` 会通过所有检查** —— 是一个真实的校验缺口！");
    println!();
    println!("  〔验证〕is_absolute() 检查能否拦住 C:data？");
    println!("    C:data 的 is_absolute() = {} → {}",
        p.is_absolute(),
        if p.is_absolute() { "不拦" } else { "拦住 ✓" });
}
