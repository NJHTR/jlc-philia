//! ★★★★★ Windows 命令行引号（第 88 项）。
//!
//! 〔★★★★ 为什么单独一个模块〕
//! 这里有**两套不同的规则**，混在一起会出错：
//! 1. **CRT / `CommandLineToArgvW` 规则** —— 用于「argv 数组 -> 命令行字符串」，
//!    由 `CreateProcess*` 再解析成 argv。
//! 2. **`cmd.exe` 脚本规则** —— 用于「已经是一条 shell 脚本字符串」，
//!    由 cmd 自己解析。**CRT 转义在这里是错的**（会把引号前塞进字面反斜杠）。
//!
//! 〔★★★★★ 来源〕
//! · codex `winutil.rs:76-112`（`quote_windows_arg`）
//! · codex `cmd_script.rs:6-19`（`cmd_script_command_line`）

/// ★★★★★ 按 CRT / `CommandLineToArgvW` 规则给**单个参数**加引号。
///
/// 来源：codex `winutil.rs:76-112`（逐行对照）。
///
/// 〔★★★★★ 规则（三条，缺一不可）〕
/// 1. **需要引号的条件**：空串、含空格、制表符、`\n`、`\r`、`"`
/// 2. **引号前的反斜杠必须成对加倍再加一个**（`2n+1`）——
///    因为 `\` 在引号前是转义符 -> 若不加倍，`a\\"` 会被解析成 `a\"`（引号逃逸）
/// 3. **结尾的反斜杠必须加倍**（`2n`）——
///    因为后面紧跟收尾引号 -> 若不加倍，引号会被反斜杠转义 -> 参数不闭合
///
/// 〔★★★★ 为什么这三条都必须有（各自的失败案例）〕
/// · 缺第 1 条的空串：`[]` 会拼成空 -> **参数消失**（位置错乱）
/// · 缺第 1 条的 `\n`：会拼成裸换行 -> CRT 按空白切分 -> **参数被拆开**
/// · 缺第 2 条：`a\"b` 拼成 `"a\"b"` -> 解析成 `a"b` -> **引号进到参数里**
/// · 缺第 3 条：`a\\` 拼成 `"a\\"` -> 收尾引号被转义 -> **参数不闭合，后续全乱**
pub fn quote_windows_arg(arg: &str) -> String { /* harmless */
    let needs_quotes = arg.is_empty()
        || arg
            .chars()
            .any(|c| matches!(c, ' ' | '\t' | '\n' | '\r' | '"'));
    if !needs_quotes {
        return arg.to_string();
    }

    let mut quoted = String::with_capacity(arg.len() + 2);
    quoted.push('"');
    let mut backslashes = 0usize;

    for ch in arg.chars() {
        match ch {
            '\\' => backslashes += 1,
            '"' => {
                /* ★ 规则 2：2n + 1 */
                quoted.push_str(&"\\".repeat(backslashes * 2 + 1));
                quoted.push('"');
                backslashes = 0;
            }
            _ => {
                if backslashes > 0 {
                    quoted.push_str(&"\\".repeat(backslashes));
                    backslashes = 0;
                }
                quoted.push(ch);
            }
        }
    }

    /* ★ 规则 3：结尾反斜杠加倍 */
    if backslashes > 0 {
        quoted.push_str(&"\\".repeat(backslashes * 2));
    }
    quoted.push('"');
    quoted
}

/// ★★★★★ 把 argv 数组拼成命令行（CRT 规则）。
///
/// 来源：codex `winutil.rs:116-124`（`argv_to_command_line` 的非 cmd 分支）。
pub fn argv_to_command_line(argv: &[String]) -> String {
    argv.iter()
        .map(|a| quote_windows_arg(a))
        .collect::<Vec<_>>()
        .join(" ")
}

/// ★★★★★ 构造 `cmd.exe /s /c "<script>"` 的**完整命令行**。
///
/// 来源：codex `cmd_script.rs:6-19`（逐行对照）。
///
/// 〔★★★★★ 为什么用 `/s`（本项的核心修复）〕
/// codex 的注释原文：
/// > The script is shell syntax. CRT argument escaping would introduce
/// > literal backslashes before its quotes. With /s, cmd strips exactly
/// > the outer pair.
///
/// 〔★★★★ 两种做法对比〕
/// · **错**：逐参数 CRT 转义再拼成一条 -> 引号前会出现**字面反斜杠** ->
///   cmd 把它当普通字符 -> 参数里多出反斜杠
/// · **对**：`/s` + 外层一对引号 -> cmd **只剥掉最外层那一对** ->
///   内层内容原样交给脚本解释器
///
/// 〔★★★★ 返回值〕`None` 表示「不是 cmd 调用」-> 调用方走 CRT 路径。
///
/// 〔★★★ 拒绝条件（照 codex）〕
/// - 不是恰好 `[cmd, /c, script]` 三个元素
/// - program 不是 cmd.exe / cmd（不区分大小写，取 basename）
/// - switch 不是 /c
/// - program 含 `"` 或 NUL（会破坏外层引号）
/// - script 含 NUL（CRT 字符串会在 NUL 处截断）
pub fn cmd_script_command_line(argv: &[String]) -> Option<String> {
    let [program, switch, script] = argv else {
        return None;
    };

    /* ★ 取 basename（路径可能带目录） */
    let name = program.rsplit(['/', '\\']).next()?;

    if !(name.eq_ignore_ascii_case("cmd.exe") || name.eq_ignore_ascii_case("cmd"))
        || !switch.eq_ignore_ascii_case("/c")
        || program.contains(['"', '\0'])
        || script.contains('\0')
    {
        return None;
    }

    /* ★★★★★ /s：cmd 只剥掉最外层一对引号 */
    Some(format!(r#""{program}" /s /c "{script}""#))
}

/// ★★★★ 判断 argv 是否是 cmd 调用（供调用方决定走哪条路径）。
pub fn is_cmd_invocation(argv: &[String]) -> bool {
    cmd_script_command_line(argv).is_some()
}

/* ----------------------------------------------------------------
 * 测试（第 88 项）
 * ---------------------------------------------------------------- */

#[cfg(test)]
mod tests {
    use super::*;

    /* ──────────────────────────────────────────────────────────
     * quote_windows_arg：三条规则
     * ────────────────────────────────────────────────────────── */

    #[test]
    fn simple_args_are_not_quoted() {
        /* ★★ 无特殊字符 -> 原样。 */
        assert_eq!(quote_windows_arg("npm"), "npm");
        assert_eq!(quote_windows_arg("C:\\Windows\\System32"), "C:\\Windows\\System32");
        assert_eq!(quote_windows_arg("a-b_c.d"), "a-b_c.d");
    }

    #[test]
    fn spaces_force_quotes() {
        /* ★★★ 含空格 -> 加引号。 */
        assert_eq!(quote_windows_arg("a b"), "\"a b\"");
        assert_eq!(quote_windows_arg(" a"), "\" a\"");
        assert_eq!(quote_windows_arg("a "), "\"a \"");
    }

    #[test]
    fn empty_arg_is_quoted() {
        /*
         * ★★★★★ 规则 1 的**最易漏**分支：空串必须加引号。
         *
         * 〔★★★★ 若不加〕空参数在命令行里**直接消失** ->
         * 后续参数**整体前移一位** -> 语义完全错乱。
         */
        assert_eq!(quote_windows_arg(""), "\"\"");
    }

    #[test]
    fn newline_and_cr_force_quotes() {
        /*
         * ★★★★★ 规则 1 的另一个易漏分支：`\n` / `\r` 必须加引号。
         *
         * 〔★★★★ 若不加〕裸换行会被 CRT 当作**参数分隔符** ->
         * 一个参数被拆成两个。
         */
        assert_eq!(quote_windows_arg("a\nb"), "\"a\nb\"");
        assert_eq!(quote_windows_arg("a\rb"), "\"a\rb\"");
        assert_eq!(quote_windows_arg("a\tb"), "\"a\tb\"");
    }

    #[test]
    fn quote_inside_arg_is_escaped_with_backslash() {
        /*
         * ★★★★★ 规则 2：引号前加 `2n+1` 个反斜杠（n=0 -> 1 个）。
         */
        assert_eq!(quote_windows_arg("a\"b"), "\"a\\\"b\"");
    }

    #[test]
    fn backslash_before_quote_is_doubled() {
        /*
         * ★★★★★ 规则 2 的关键：**引号前的反斜杠必须成对加倍**。
         *
         * 〔★★★★ 输入 `a\\"b`（一个反斜杠 + 引号）〕
         * 反斜杠计数 n=1 -> 输出 `2*1+1 = 3` 个反斜杠 + 引号。
         * 〔★★★ 若只加 1 个（`\\"`）-> CRT 解析成转义引号 ->
         *   引号进到参数里，参数边界错乱。
         */
        let out = quote_windows_arg("a\\\"b");
        assert_eq!(out, "\"a\\\\\\\"b\"", "★★★★ 应为 3 个反斜杠 + 引号");
    }

    #[test]
    fn trailing_backslashes_are_doubled() {
        /*
         * ★★★★★ 规则 3：**结尾反斜杠必须加倍**。
         *
         * 〔★★★★ 为什么〕结尾反斜杠后面紧跟**收尾引号** ->
         * 若不加倍，收尾引号被反斜杠转义 -> **参数不闭合** ->
         * 后续所有参数都会被吞进这一个。
         */
        /* `a\` —— 需要引号吗？不含空格/引号 -> 不需要 -> 原样 */
        assert_eq!(quote_windows_arg("a\\"), "a\\");

        /* `a\ b` —— 含空格 -> 加引号 + 结尾反斜杠加倍 */
        let out = quote_windows_arg("a\\ b");
        assert!(!out.ends_with("\\\""), "★★★★ 结尾不能是单个反斜杠+引号: {out}");
    }

    #[test]
    fn trailing_backslash_inside_quotes_is_doubled() {
        /*
         * ★★★★★ 直接构造「结尾反斜杠 + 需要引号」的场景。
         *
         * 〔★★★★ 输入 `dir\`（末尾一个反斜杠）+ 含空格 -> 需要引号〕
         * 用 `dir\ x` 后手工核对：
         * 内容 `dir\ x` -> 反斜杠不在结尾（中间有空格）-> 不加倍。
         * 要测「结尾反斜杠」，用 `" x\"`（结尾反斜杠 + 含空格）。
         */
        let arg = " x\\"; /* 空格 + x + 反斜杠（结尾） */
        let out = quote_windows_arg(arg);

        /* 应为 " x\" -> 引号包裹，结尾反斜杠加倍成 2 个 */
        assert_eq!(out, "\" x\\\\\"", "★★★★ 结尾反斜杠应加倍: {out}");
    }

    #[test]
    fn argv_to_command_line_joins_with_spaces() {
        /* ★★★ argv -> 命令行。 */
        let argv: Vec<String> = vec!["a".to_string(), "b c".to_string(), "".to_string()];
        assert_eq!(argv_to_command_line(&argv), "a \"b c\" \"\"");
    }

    #[test]
    fn argv_to_command_line_empty() {
        /* ★★ 空 argv -> 空串。 */
        assert_eq!(argv_to_command_line(&[]), "");
    }

    /* ──────────────────────────────────────────────────────────
     * cmd_script_command_line：/s 规则
     * ────────────────────────────────────────────────────────── */

    #[test]
    fn cmd_invocation_uses_slash_s() {
        /*
         * ★★★★★ 核心修复：必须带 **`/s`**。
         *
         * 〔★★★★ 为什么〕`/s` 让 cmd **只剥掉最外层一对引号** ->
         * 内层内容原样交给脚本解释器。
         * 〔★★★ 若不带 `/s`〕cmd 的剥引号规则不同 ->
         * 可能多剥一层 -> 脚本里的引号丢失 -> **命令语义变化**。
         */
        let argv: Vec<String> = vec![
            "cmd.exe".to_string(),
            "/c".to_string(),
            "npm --version".to_string(),
        ];
        let out = cmd_script_command_line(&argv).expect("应是 cmd 调用");

        assert!(out.contains("/s"), "★★★★★ 必须带 /s: {out}");
        assert!(out.contains("/c"), "★★★ 必须带 /c: {out}");
        assert_eq!(out, "\"cmd.exe\" /s /c \"npm --version\"", "★★★★ 格式");
    }

    #[test]
    fn cmd_path_with_directory_works() {
        /* ★★★ 带目录的 cmd 路径 -> 取 basename 判断。 */
        let argv: Vec<String> = vec![
            "C:\\Windows\\System32\\cmd.exe".to_string(),
            "/c".to_string(),
            "echo hi".to_string(),
        ];
        let out = cmd_script_command_line(&argv).expect("应是 cmd 调用");
        assert!(out.starts_with("\"C:\\Windows\\System32\\cmd.exe\""), "{out}");
        assert!(out.contains("/s"), "{out}");
    }

    #[test]
    fn cmd_name_is_case_insensitive() {
        /* ★★★ CMD.EXE / Cmd / CMD 都要识别。 */
        for prog in ["CMD.EXE", "Cmd", "cmd", "cmd.exe"] {
            let argv: Vec<String> = vec![prog.to_string(), "/c".to_string(), "x".to_string()];
            assert!(
                cmd_script_command_line(&argv).is_some(),
                "★★★ {prog} 应被识别为 cmd"
            );
        }
    }

    #[test]
    fn switch_must_be_slash_c() {
        /* ★★★★ 不是 /c -> 不走这条路径（返回 None）。 */
        for sw in ["/k", "/K", "-c", "c"] {
            let argv: Vec<String> = vec!["cmd.exe".to_string(), sw.to_string(), "x".to_string()];
            assert!(
                cmd_script_command_line(&argv).is_none(),
                "★★★★ {sw} 不是 /c -> 应返回 None"
            );
        }
    }

    #[test]
    fn non_cmd_program_returns_none() {
        /* ★★★ 非 cmd -> None（调用方走 CRT 路径）。 */
        let argv: Vec<String> = vec!["powershell.exe".to_string(), "/c".to_string(), "x".to_string()];
        assert!(cmd_script_command_line(&argv).is_none());
    }

    #[test]
    fn wrong_arity_returns_none() {
        /* ★★★ 不是恰好三个元素 -> None。 */
        assert!(cmd_script_command_line(&[]).is_none());
        assert!(cmd_script_command_line(&["cmd.exe".to_string()]).is_none());
        assert!(cmd_script_command_line(&["cmd.exe".to_string(), "/c".to_string()]).is_none());
        assert!(cmd_script_command_line(&[
            "cmd.exe".to_string(),
            "/c".to_string(),
            "x".to_string(),
            "y".to_string(),
        ])
        .is_none());
    }

    #[test]
    fn quote_in_program_returns_none() {
        /*
         * ★★★★★ program 含 `"` -> 必须拒绝。
         *
         * 〔★★★★ 为什么〕外层格式是 `"{program}" /s /c "..."` ->
         * program 里的引号会**提前闭合外层引号** -> 后续 " /s /c " 变成命令的一部分 ->
         * **注入**。
         *
         * ★★★★★ 必须**隔离**引号检查（破坏验证暴露的真实测试缺口）。
         *
         * 〔★★★★ 原本用 `cmd".exe`〕但那会先被**名称检查**拒绝
         * （basename `cmd".exe` ≠ `cmd.exe`）-> 走不到引号检查 ->
         * **去掉引号检查时测试仍通过**（没抓到，实测确认）。
         *
         * 〔★★★ 修法〕用 `C:\a"b\cmd.exe` ——
         * basename 仍是 `cmd.exe`（通过名称检查），但**整体含引号** ->
         * **只有引号检查能拒绝它**。
         */
        let argv: Vec<String> = vec![
            "C:\\a\"b\\cmd.exe".to_string(),
            "/c".to_string(),
            "x".to_string(),
        ];

        /* ① 先确认 basename 判断确实通过（否则测不到引号检查） */
        let prog = argv[0].as_str();
        let name = prog.rsplit(['/', '\\']).next().unwrap();
        assert_eq!(name, "cmd.exe", "★★★★ basename 必须是 cmd.exe（隔离前置检查）");

        /* ② 引号检查必须拒绝 */
        assert!(
            cmd_script_command_line(&argv).is_none(),
            "★★★★★ program 含引号必须拒绝（会闭合外层引号）"
        );
    }

    #[test]
    fn nul_in_script_returns_none() {
        /*
         * ★★★★★ script 含 NUL -> 拒绝。
         *
         * 〔★★★★ 为什么〕CRT 字符串在 NUL 处**截断** ->
         * 后面的内容被静默丢弃 -> 命令**被截短**。
         */
        let argv: Vec<String> = vec!["cmd.exe".to_string(), "/c".to_string(), "x\u{0}y".to_string()];
        assert!(cmd_script_command_line(&argv).is_none(), "★★★★ NUL 必须拒绝");
    }

    #[test]
    fn is_cmd_invocation_matches() {
        /* ★★ 辅助判断。 */
        let yes: Vec<String> = vec!["cmd.exe".to_string(), "/c".to_string(), "x".to_string()];
        assert!(is_cmd_invocation(&yes));

        let no: Vec<String> = vec!["foo.exe".to_string(), "/c".to_string(), "x".to_string()];
        assert!(!is_cmd_invocation(&no));
    }

    /* ──────────────────────────────────────────────────────────
     * ★★★★★ 与旧实现（main.rs 的朴素 quote）对比：证明修复的必要性
     * ────────────────────────────────────────────────────────── */

    fn old_quote(s: &str) -> String {
        /* 旧实现（有缺陷）—— 仅供对比 */
        if !s.contains(' ') && !s.contains('\t') && !s.contains('"') {
            return s.to_string();
        }
        format!("\"{}\"", s.replace('"', "\\\""))
    }

    #[test]
    fn new_impl_fixes_empty_arg() {
        /*
         * ★★★★★ 旧实现：空串不加引号（`""` 变成空）-> 参数消失。
         * 新实现：加引号。
         */
        assert_eq!(old_quote(""), "", "★★ 旧实现确实不加引号");
        assert_eq!(quote_windows_arg(""), "\"\"", "★★★★ 新实现加引号");
        assert_ne!(old_quote(""), quote_windows_arg(""), "★★★★★ 两者不同 -> 修复生效");
    }

    #[test]
    fn new_impl_fixes_newline_arg() {
        /*
         * ★★★★★ 旧实现：含 `\n` 不加引号 -> 裸换行 -> CRT 拆参数。
         * 新实现：加引号。
         */
        assert_eq!(old_quote("a\nb"), "a\nb", "★★ 旧实现不加引号");
        assert_eq!(quote_windows_arg("a\nb"), "\"a\nb\"", "★★★★ 新实现加引号");
    }

    #[test]
    fn new_impl_fixes_trailing_backslash() {
        /*
         * ★★★★★ 旧实现：` x\` -> `" x\"` -> 收尾引号被反斜杠转义 -> 不闭合。
         * 新实现：结尾反斜杠加倍 -> `" x\\"`。
         */
        let arg = " x\\";
        let old = old_quote(arg);
        let new = quote_windows_arg(arg);

        assert_eq!(old, "\" x\\\"", "★★ 旧实现：单个反斜杠 + 引号（不闭合）");
        assert_eq!(new, "\" x\\\\\"", "★★★★ 新实现：双反斜杠 + 引号（闭合）");
        assert_ne!(old, new, "★★★★★ 修复生效");
    }

    #[test]
    fn new_impl_fixes_backslash_before_quote() {
        /*
         * ★★★★★ 旧实现：`a\"b` -> `"a\\\"b"`（1 个反斜杠）->
         * CRT 解析成 `a"b` -> 引号进到参数里。
         * 新实现：`2n+1 = 3` 个反斜杠 -> CRT 解析成 `a\"b`（保留反斜杠 + 字面引号）。
         */
        let arg = "a\\\"b";
        let old = old_quote(arg);
        let new = quote_windows_arg(arg);

        assert_ne!(old, new, "★★★★★ 反斜杠+引号的转义不同 -> 修复生效");
        assert!(
            new.matches('\\').count() > old.matches('\\').count(),
            "★★★★ 新实现反斜杠更多（2n+1）: old={old:?} new={new:?}"
        );
    }
}