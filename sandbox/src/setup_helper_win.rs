//! S1 的系统调用层：提权 helper 的启动（`ShellExecuteExW(runas)`）。
//!
//! 〔源码依据（逐行）〕
//! codex `setup.rs`：
//!   · `:860`（`quote_arg` —— Windows 命令行引号转义）
//!   · `:1028`（`ShellExecuteExW` 调用）
//!   · `:1035`（`SHELLEXECUTEINFOW` 字段）
//!   · `:1045`（`ShellExecuteExW` + 错误判定）
//!   · `:1055`（`ERROR_CANCELLED` → 专门错误码）
//!
//! 〔★★★★★ 本模块最关键的安全约束：**测试绝不能真的启动**〕
//! `ShellExecuteExW(verb="runas")` 会**真的弹出 UAC 对话框**。
//! 实测（`probe_shellexecute`）：
//!   · `consent.exe` 出现 → **阻塞调用线程 90 秒以上**
//!   · 用户取消 → `ERROR_CANCELLED = 1223`
//!
//! **→ 本模块的测试全部只验证「参数构造」与「判定逻辑」，不调用 `ShellExecuteExW`。**
//! **→ 真实启动路径标记为 INCONCLUSIVE（需人工配合点 UAC）。**
//!
//! 〔★★ 与 A8/I5 不同的地方〕
//! A8/I5 的系统调用可以「安全地真实执行一部分」（读 DACL / 读文件属性）。
//! **S1 没有这样的部分** —— 任何真实启动都会弹 UAC。
//! → 本模块的验证强度**低于** A8/I5，必须如实标注。

use std::path::Path;

use windows::Win32::Foundation::{CloseHandle, GetLastError};
use windows::Win32::System::Threading::{
    GetExitCodeProcess, WaitForSingleObject, INFINITE,
};
use windows::Win32::UI::Shell::{
    ShellExecuteExW, SEE_MASK_NOASYNC, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW,
};

use crate::setup_helper::{
    judge_launch, LaunchVerdict, ERROR_CANCELLED,
};

/* ────────────────────────────────────────────────────────────
 * 一、★★★ 命令行引号转义（照 codex 逐行）
 * ──────────────────────────────────────────────────────────── */

/// Windows 命令行参数转义。
///
/// 来源：codex `setup.rs:860`（`quote_arg`）
///
/// 〔★★★ 算法（Windows `CreateProcess` 的规则）〕
/// 1. 若参数不含空格/制表符/换行/引号 → **原样返回**
/// 2. 否则包裹在 `"` 中
/// 3. 处理连续反斜杠：
///    · `n` 个反斜杠 **后跟引号** → 输出 `2n+1` 个反斜杠 + 引号
///    · `n` 个反斜杠 **后跟普通字符** → 输出 `n` 个反斜杠原样
///    · **结尾**的 `n` 个反斜杠 → 输出 `2n` 个
///
/// 〔为什么结尾要 `2n`〕
/// 若只输出 `n` 个，紧随的收尾引号 `"` 会被解析器当成「被转义的引号」→
/// **参数不结束** → 命令行解析错乱。
///
/// 〔本模块为什么需要它〕
/// payload 是 base64（不含特殊字符），但**通用转义必须正确** ——
/// 将来若参数含路径（可能含空格）就会用到。
pub fn quote_arg(arg: &str) -> String {
    let needs_quotes = arg.is_empty()
        || arg
            .chars()
            .any(|c| matches!(c, ' ' | '\t' | '\n' | '\r' | '"'));

    if !needs_quotes {
        return arg.to_string();
    }

    let mut out = String::from("\"");
    let mut backslashes = 0usize;

    for ch in arg.chars() {
        match ch {
            '\\' => backslashes += 1,
            '"' => {
                /* 反斜杠翻倍 + 1，然后输出转义引号 */
                out.push_str(&"\\".repeat(backslashes * 2 + 1));
                out.push('"');
                backslashes = 0;
            }
            other => {
                /* 普通字符：先把积累的反斜杠原样输出 */
                if backslashes > 0 {
                    out.push_str(&"\\".repeat(backslashes));
                    backslashes = 0;
                }
                out.push(other);
            }
        }
    }

    /* 结尾的反斜杠要翻倍（否则会转义收尾引号） */
    if backslashes > 0 {
        out.push_str(&"\\".repeat(backslashes * 2));
    }
    out.push('"');
    out
}

/* ────────────────────────────────────────────────────────────
 * 二、启动参数的构造（纯逻辑，可完整测试）
 * ──────────────────────────────────────────────────────────── */

/// 启动 helper 所需的参数。
///
/// 〔为什么单独抽出这个结构〕
/// `SHELLEXECUTEINFOW` 含裸指针，无法安全地在测试里构造/比较。
/// → 把「要传什么」抽成纯数据，可完整测试；真正转成 `SHELLEXECUTEINFOW`
///   只在真实启动时做一次（且那条路径标记 INCONCLUSIVE）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LaunchSpec {
    /// 动词（固定 `"runas"`）。
    pub verb: String,
    /// helper 的可执行文件路径。
    pub file: String,
    /// 参数（已转义）。
    pub parameters: String,
    /// 窗口显示方式（`0` = `SW_HIDE`）。
    pub show: i32,
    /// `fMask` 标志位。
    pub mask_flags: u32,
}

impl LaunchSpec {
    /// 由 helper 路径与 payload 构造启动参数。
    ///
    /// 来源：codex `setup.rs:1028-1049`
    ///
    /// 〔★★★ 三个必须照抄的字段〕
    /// 1. `verb = "runas"` —— 请求提权
    /// 2. `fMask = SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC`
    ///    · `NOCLOSEPROCESS` → 拿 `hProcess` 以便等退出码
    ///    · `NOASYNC` → **同步激活**（codex 注释：在没有消息循环的线程上必需）
    /// 3. `show = 0`（`SW_HIDE`）—— 隐藏 helper 窗口
    pub fn new(helper_path: &Path, payload: &str) -> Self {
        Self {
            verb: "runas".to_string(),
            file: helper_path.to_string_lossy().into_owned(),
            parameters: quote_arg(payload),
            show: 0, /* SW_HIDE */
            mask_flags: SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC,
        }
    }

    /// 是否包含必需的标志位。
    ///
    /// 〔为什么需要校验〕
    /// 若漏掉 `NOCLOSEPROCESS` → 拿不到 `hProcess` → **无法等待/获取退出码**。
    /// 若漏掉 `NOASYNC` → 在无消息循环的线程上**可能挂起**。
    pub fn has_required_flags(&self) -> bool {
        (self.mask_flags & SEE_MASK_NOCLOSEPROCESS) != 0
            && (self.mask_flags & SEE_MASK_NOASYNC) != 0
    }

    /// 是否使用 `runas` 动词。
    pub fn uses_runas(&self) -> bool {
        self.verb == "runas"
    }

    /// 校验参数完整性（启动前的自检）。
    pub fn validate(&self) -> Result<(), String> {
        if !self.uses_runas() {
            return Err(format!(
                "verb 必须是 \"runas\"（请求提权），实际 {:?}",
                self.verb
            ));
        }
        if !self.has_required_flags() {
            return Err(format!(
                "fMask 必须含 NOCLOSEPROCESS({:#x}) | NOASYNC({:#x})，实际 {:#x}",
                SEE_MASK_NOCLOSEPROCESS,
                SEE_MASK_NOASYNC,
                self.mask_flags
            ));
        }
        if self.file.is_empty() {
            return Err("helper 路径不能为空".to_string());
        }
        if self.show != 0 {
            return Err(format!(
                "show 应为 0（SW_HIDE，隐藏 helper 窗口），实际 {}",
                self.show
            ));
        }
        Ok(())
    }
}

/* ────────────────────────────────────────────────────────────
 * 三、★★★ 真实启动（标记 INCONCLUSIVE —— 会弹 UAC）
 * ──────────────────────────────────────────────────────────── */

/// 一次启动的结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LaunchResult {
    /// 判定结果。
    pub verdict: LaunchVerdict,
    /// 原始 Win32 错误码（0 = 成功）。
    pub last_error: u32,
}

/// ★★★ **真实启动 helper（会弹出 UAC）**。
///
/// 来源：codex `setup.rs:1045`
///
/// # ⚠️⚠️⚠️ 警告：此函数会**真的弹出 UAC 对话框**
///
/// 〔为什么仍然提供这个函数〕
/// 生产代码必须有真实启动能力 —— 否则提权安装无法工作。
///
/// 〔为什么测试不调用它〕
/// 实测（`probe_shellexecute`）：`consent.exe` 出现 → 阻塞 90 秒以上；
/// 无人点击时会永久挂起。
/// **→ 自动化测试里调用它会让测试套件挂死。**
///
/// 〔因此本函数标记为 INCONCLUSIVE〕
/// **本会话从未执行过本函数的真实路径。**
/// 验证强度：逐行对照 codex + `LaunchSpec` 的参数测试 + `judge_launch` 的判定测试。
/// **真实启动能否成功，未验证。**
///
/// # Safety
/// 调用方必须接受：会弹出 UAC；可能长时间阻塞。
pub unsafe fn launch_helper_elevated(spec: &LaunchSpec) -> LaunchResult {
    /* 启动前自检 */
    if let Err(e) = spec.validate() {
        return LaunchResult {
            verdict: LaunchVerdict::LaunchFailed {
                code: 0,
                message: format!("启动参数校验失败: {e}"),
            },
            last_error: 0,
        };
    }

    let verb_w = wide(&spec.verb);
    let file_w = wide(&spec.file);
    let params_w = wide(&spec.parameters);

    let mut sei: SHELLEXECUTEINFOW = std::mem::zeroed();
    sei.cbSize = std::mem::size_of::<SHELLEXECUTEINFOW>() as u32;
    sei.fMask = spec.mask_flags;
    sei.lpVerb = windows::core::PCWSTR(verb_w.as_ptr());
    sei.lpFile = windows::core::PCWSTR(file_w.as_ptr());
    sei.lpParameters = windows::core::PCWSTR(params_w.as_ptr());
    sei.nShow = spec.show;

    let ok = ShellExecuteExW(&mut sei);
    let last_error = if ok.is_err() {
        GetLastError().0
    } else {
        0
    };

    let hprocess = sei.hProcess;

    if ok.is_err() || hprocess.is_invalid() {
        return LaunchResult {
            verdict: judge_launch(if last_error == 0 { 1 } else { last_error }, None),
            last_error,
        };
    }

    /* 等待 helper 退出并取退出码 */
    WaitForSingleObject(hprocess, INFINITE);
    let mut exit_code: u32 = 1;
    let _ = GetExitCodeProcess(hprocess, &mut exit_code);
    let _ = CloseHandle(hprocess);

    LaunchResult {
        verdict: judge_launch(0, Some(exit_code as i32)),
        last_error: 0,
    }
}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/* ────────────────────────────────────────────────────────────
 * 四、只读探测：辅助函数
 * ──────────────────────────────────────────────────────────── */

/// 判断 `ERROR_CANCELLED` 是否代表「用户主动取消」。
///
/// 来源：codex `setup.rs:1049`（`if last_error == ERROR_CANCELLED`）
///
/// 〔为什么单独抽出〕
/// 这是**唯一的「用户主动行为」判定** —— 与「失败」的处置完全不同：
///   · 用户取消 → 不该报「安装失败」，应提示「你取消了」
///   · 其它失败 → 安装失败
pub fn is_user_cancelled(last_error: u32) -> bool {
    last_error == ERROR_CANCELLED
}

#[cfg(test)]
mod tests {
    use super::*;

    /* ── ★★★ quote_arg（照 codex 逐行）── */

    #[test]
    fn quote_arg_no_special_chars_passthrough() {
        assert_eq!(quote_arg("simple"), "simple");
        assert_eq!(quote_arg("a-b_c.d"), "a-b_c.d");
        assert_eq!(quote_arg("ABC123+/="), "ABC123+/=", "base64 字符集无需引号");
    }

    #[test]
    fn quote_arg_empty_becomes_quoted_empty() {
        /*
         * 空参数必须写成 `""` —— 否则命令行解析器会把下一个参数当成它的值。
         */
        assert_eq!(quote_arg(""), "\"\"");
    }

    #[test]
    fn quote_arg_with_space_is_quoted() {
        assert_eq!(quote_arg("a b"), "\"a b\"");
        assert_eq!(quote_arg("C:\\Program Files\\x"), "\"C:\\Program Files\\x\"");
    }

    #[test]
    fn quote_arg_with_tab_and_newline_quoted() {
        assert_eq!(quote_arg("a\tb"), "\"a\tb\"");
        assert_eq!(quote_arg("a\nb"), "\"a\nb\"");
        assert_eq!(quote_arg("a\rb"), "\"a\rb\"");
    }

    #[test]
    fn quote_arg_with_quote_is_escaped() {
        /*
         * `"` → `\"`
         * 输入 `a"b` → 输出 `"a\"b"`
         */
        assert_eq!(quote_arg("a\"b"), "\"a\\\"b\"");
    }

    #[test]
    fn quote_arg_backslash_before_quote_doubles() {
        /*
         * ★ 关键：`n` 个反斜杠 + 引号 → `2n+1` 个反斜杠 + 引号
         *
         * 输入 `a\"b`（内容：a, \, ", b）
         * 期望：   `"a\\\"b"`（内容：", a, \, \, \, ", b, "）
         */
        assert_eq!(quote_arg("a\\\"b"), "\"a\\\\\\\"b\"");
    }

    #[test]
    fn quote_arg_trailing_backslashes_double() {
        /*
         * ★★★ 结尾反斜杠必须翻倍。
         *
         * 输入 `a\\`（a + 2 个反斜杠）→ 需要引号吗？不含特殊字符 → 原样返回。
         * 但若同时含空格：`a b\\` → 包裹 + 结尾 2 个反斜杠翻成 4 个。
         */
        assert_eq!(quote_arg("a b\\\\"), "\"a b\\\\\\\\\"");
    }

    #[test]
    fn quote_arg_single_trailing_backslash_with_space() {
        /*
         * 输入 `a b\` → 输出 `"a b\\"`
         */
        assert_eq!(quote_arg("a b\\"), "\"a b\\\\\"");
    }

    #[test]
    fn quote_arg_backslash_not_before_quote_preserved() {
        /*
         * 反斜杠后跟普通字符 → 原样保留（不翻倍）。
         * 输入 `a b\c` → 输出 `"a b\c"`
         */
        assert_eq!(quote_arg("a b\\c"), "\"a b\\c\"");
    }

    #[test]
    fn quote_arg_roundtrip_base64_payload() {
        /*
         * 实际使用的 payload 是 base64 → 不含特殊字符 → 原样返回。
         */
        let payload = "eyJvZmZsaW5lIjoiSmxjU2FuZGJveE9mZmxpbmUifQ==";
        assert_eq!(quote_arg(payload), payload, "★ base64 原样返回（无需转义）");
        assert!(!quote_arg(payload).contains('"'));
    }

    /* ── ★★★ LaunchSpec 参数构造 ── */

    #[test]
    fn launch_spec_uses_runas() {
        let spec = LaunchSpec::new(Path::new("C:\\x\\helper.exe"), "payload");
        assert_eq!(spec.verb, "runas", "★★ 必须用 runas 动词请求提权");
        assert!(spec.uses_runas());
    }

    #[test]
    fn launch_spec_has_both_required_flags() {
        let spec = LaunchSpec::new(Path::new("C:\\x\\helper.exe"), "p");
        assert_eq!(
            spec.mask_flags,
            SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC,
            "★★ fMask 必须含 NOCLOSEPROCESS | NOASYNC"
        );
        assert!(spec.has_required_flags());
    }

    #[test]
    fn launch_spec_hides_window() {
        let spec = LaunchSpec::new(Path::new("C:\\x\\helper.exe"), "p");
        assert_eq!(spec.show, 0, "★ nShow=0 即 SW_HIDE（隐藏 helper 窗口）");
    }

    #[test]
    fn launch_spec_quotes_payload() {
        let spec = LaunchSpec::new(Path::new("C:\\x\\helper.exe"), "a b");
        assert_eq!(spec.parameters, "\"a b\"", "★ 含空格的参数必须被引号包裹");
    }

    #[test]
    fn launch_spec_validate_accepts_correct_spec() {
        let spec = LaunchSpec::new(Path::new("C:\\x\\helper.exe"), "payload");
        assert!(spec.validate().is_ok(), "{:?}", spec.validate().err());
    }

    #[test]
    fn launch_spec_validate_rejects_wrong_verb() {
        let mut spec = LaunchSpec::new(Path::new("C:\\x\\helper.exe"), "p");
        spec.verb = "open".to_string();
        let r = spec.validate();
        assert!(r.is_err(), "★★ 非 runas 必须被拒（否则不会提权）");
        assert!(r.unwrap_err().contains("runas"));
    }

    #[test]
    fn launch_spec_validate_rejects_missing_noasync() {
        let mut spec = LaunchSpec::new(Path::new("C:\\x\\helper.exe"), "p");
        spec.mask_flags = SEE_MASK_NOCLOSEPROCESS; /* 缺 NOASYNC */
        let r = spec.validate();
        assert!(r.is_err(), "★★ 缺 NOASYNC 必须被拒（无消息循环的线程上可能挂起）");
        assert!(r.unwrap_err().contains("NOASYNC"));
    }

    #[test]
    fn launch_spec_validate_rejects_missing_noclose() {
        let mut spec = LaunchSpec::new(Path::new("C:\\x\\helper.exe"), "p");
        spec.mask_flags = SEE_MASK_NOASYNC; /* 缺 NOCLOSEPROCESS */
        let r = spec.validate();
        assert!(r.is_err(), "★★ 缺 NOCLOSEPROCESS 必须被拒（拿不到 hProcess → 无法等退出码）");
        assert!(r.unwrap_err().contains("NOCLOSEPROCESS"));
    }

    #[test]
    fn launch_spec_validate_rejects_empty_file() {
        let mut spec = LaunchSpec::new(Path::new(""), "p");
        spec.file = String::new();
        assert!(spec.validate().is_err(), "空路径必须被拒");
    }

    #[test]
    fn launch_spec_validate_rejects_visible_window() {
        let mut spec = LaunchSpec::new(Path::new("C:\\x\\helper.exe"), "p");
        spec.show = 1; /* SW_SHOWNORMAL */
        let r = spec.validate();
        assert!(r.is_err(), "★ show 应为 0（SW_HIDE）");
        assert!(r.unwrap_err().contains("SW_HIDE"));
    }

    /* ── ★★ 用户取消判定 ── */

    #[test]
    fn user_cancelled_is_1223() {
        assert!(
            is_user_cancelled(ERROR_CANCELLED),
            "★★ ERROR_CANCELLED({ERROR_CANCELLED}) 应判为用户取消"
        );
        assert!(!is_user_cancelled(0));
        assert!(!is_user_cancelled(5));
        assert!(!is_user_cancelled(2));
    }

    /* ── ★★★ judge_launch 与 LaunchSpec 的组合 ── */

    #[test]
    fn judge_treats_cancelled_as_user_action_not_failure() {
        /*
         * ★★★ 这是本模块最重要的语义区分。
         * 用户取消 UAC 不是「安装失败」——应提示「你取消了」。
         */
        let v = judge_launch(ERROR_CANCELLED, None);
        assert_eq!(v, LaunchVerdict::UserCancelled);
        assert!(v.is_user_action(), "★★ 应标记为用户主动行为");
        assert!(!v.is_success());
        assert!(v.explain().contains("取消"));
    }

    #[test]
    fn judge_success_after_helper_exits_zero() {
        assert_eq!(judge_launch(0, Some(0)), LaunchVerdict::Success);
    }

    #[test]
    fn judge_helper_nonzero_exit_is_failure() {
        assert_eq!(judge_launch(0, Some(1)), LaunchVerdict::HelperFailed { exit_code: 1 });
    }

    #[test]
    fn judge_launch_error_is_launch_failed() {
        match judge_launch(5, None) {
            LaunchVerdict::LaunchFailed { code, .. } => assert_eq!(code, 5),
            other => panic!("应 LaunchFailed，实际 {other:?}"),
        }
    }

    /* ── ★★★ 关键：本模块不真实启动 ── */

    #[test]
    fn module_does_not_actually_launch_in_tests() {
        /*
         * ★★★★★ 这个测试是**声明式**的：它提醒任何后来的维护者，
         * 本测试模块**绝不能**调用 `launch_helper_elevated`。
         *
         * 〔为什么〕
         * 那个函数会真的弹出 UAC 对话框 → 阻塞测试线程 90+ 秒 → 测试套件挂死。
         * 实测（probe_shellexecute）：consent.exe 出现后调用线程被阻塞。
         *
         * 〔本测试做什么〕
         * 只验证 `launch_helper_elevated` 存在且签名正确（编译期检查），
         * 不调用它。
         */
        // 编译期断言：函数存在且签名符合预期
        let _f: unsafe fn(&LaunchSpec) -> LaunchResult = launch_helper_elevated;
        assert!(true, "仅做编译期签名检查，不调用真实启动");
    }
}
