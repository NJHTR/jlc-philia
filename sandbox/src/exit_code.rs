//! ★★★★★ 退出码语义分类（第 89 项）。
//!
//! 〔★★★★★ 为什么需要这个模块（修的真实缺陷）〕
//! `sandbox/src/main.rs` 的旧 `map_exit_code` 把用户命令的退出码**原样透出**：
//! · 用户命令 `exit 126` -> 返回 126 -> 上层按 `126 => SANDBOX_DENIED` 判定
//!   -> **把「命令自己退出 126」误判成「被沙箱拒绝」**
//! · 用户命令 `exit 125` -> 同理误判成「沙箱自身失败」
//!
//! 〔★★★ 实测反证了一处文档声称〕
//! `docs/permission-sandbox-design.md:2160` 声称我方「误判：无」—— **那条是错的**。
//!
//! 〔★★★★★ 根因：退出码是**单一整数**，无法表达「谁设的」〕
//! 只有**产生退出码的地方**才知道 -> 必须由那里**显式传进来**，
//! 而不是让上层靠数字猜。

/// 沙箱自身失败的退出码（设计 §9.1）。
pub const EXIT_SANDBOX_FAILED: u8 = 125;

/// 被沙箱拒绝的退出码（设计 §9.1）。
pub const EXIT_SANDBOX_DENIED: u8 = 126;

/// ★★★★★ 一次执行的退出码**语义分类**。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ExitClass {
    /// 实际退出码（原样，保持对上层兼容）。
    pub code: u8,
    /// ★★★★★ 是否**沙箱自身**出错（不是命令失败）。
    pub sandbox_fault: bool,
    /// ★★★★★ 是否**被沙箱拒绝**（不是命令失败）。
    pub denied: bool,
}

impl ExitClass {
    /// ★★★★ 是否应当视为「命令自己的结果」（而不是沙箱问题）。
    ///
    /// 〔★★★★ 关键判据〕`!sandbox_fault && !denied`。
    pub fn is_command_result(&self) -> bool {
        !self.sandbox_fault && !self.denied
    }
}

/// ★★★★★ 把一次执行的退出码分类（**纯函数**）。
///
/// # 参数
/// - `code`：原始退出码（u32，Windows 原生）
/// - `from_sandbox`：这个退出码是否是**沙箱代码**产生的
///   · `true`  -> 125/126 按设计 §9.1 解释为沙箱语义
///   · `false` -> **125/126 只是数字**，不得赋予沙箱语义
///
/// 〔★★★★★ 为什么必须有 `from_sandbox` 参数〕
/// 退出码里**没有**「谁设的」这个信息 ->
/// 只能由**产生退出码的那一处**告诉调用方 ->
/// **这是本项的核心修复：把「谁设的」变成显式参数，而不是靠数字猜。**
///
/// 〔★★★ 上层应当怎么用〕
/// 有附加信息时看 `sandbox_fault` / `denied`；
/// **只有退出码**时应当**保守地按命令失败处理** ——
/// 因为「把命令失败误报成沙箱拒绝」比反过来更危险
/// （前者会让上层以为可以重试或降级，实际只是命令自己失败了）。
pub fn classify_exit(code: u32, from_sandbox: bool) -> ExitClass {
    /*
     * 〔★★★ 超出 u8 的退出码 -> 归一成 1〕
     * Windows 退出码是 u32，但 shell 只认低 8 位 ->
     * 直接 `as u8` 会**静默丢掉高位**（如 `0x100` -> 0，看起来像成功）->
     * 归一成 1 更诚实。
     */
    let byte = if code <= 255 { code as u8 } else { 1 };

    if !from_sandbox {
        /*
         * ★★★★★ **命令自己的退出码** -> 绝不带沙箱语义。
         *
         * 〔★★★★ 即使它是 125/126〕用户命令完全可以 `exit 126` ->
         * 那是**命令的选择**，不是沙箱拒绝。
         */
        return ExitClass {
            code: byte,
            sandbox_fault: false,
            denied: false,
        };
    }

    ExitClass {
        code: byte,
        sandbox_fault: byte == EXIT_SANDBOX_FAILED,
        denied: byte == EXIT_SANDBOX_DENIED,
    }
}

/// ★★★★ 把 Windows 错误码映射成「命令启动失败」的退出码。
///
/// 〔★★★★ 与 [`classify_exit`] 的分工〕
/// · `classify_exit` —— 已有退出码，判断语义
/// · 本函数 —— **命令还没跑起来**（启动失败），把 Win32 错误码转成退出码
///
/// 〔★★★★★ 为什么 `ERROR_ACCESS_DENIED`(5) -> 126〕
/// 启动时访问被拒 = **沙箱拒绝**（不是命令自己 exit 5）->
/// 这种情况下**确实是沙箱语义** -> 映射到 126 是正确且安全的。
/// 〔★★ 对照：命令跑起来后自己 `exit 5` -> 走 `classify_exit(5, false)` ->
///    `denied = false` -> **不会被误判**。〕
pub fn map_spawn_failure(win32: u32) -> ExitClass {
    const ERROR_ACCESS_DENIED: u32 = 5;

    if win32 == ERROR_ACCESS_DENIED {
        return ExitClass {
            code: EXIT_SANDBOX_DENIED,
            sandbox_fault: false,
            denied: true,
        };
    }

    /* 其它启动失败 -> 沙箱自身失败（不是命令失败） */
    ExitClass {
        code: EXIT_SANDBOX_FAILED,
        sandbox_fault: true,
        denied: false,
    }
}

/* ----------------------------------------------------------------
 * 测试（第 89 项）
 * ---------------------------------------------------------------- */

#[cfg(test)]
mod tests {
    use super::*;

    /* ──────────────────────────────────────────────────────────
     * ★★★★★ 核心：命令的 125/126 **不得**带沙箱语义
     * ────────────────────────────────────────────────────────── */

    #[test]
    fn command_exit_126_is_not_denied() {
        /*
         * ★★★★★ 本项存在的**唯一理由**。
         *
         * 〔★★★★ 旧实现的缺陷〕用户命令 `exit 126` -> `map_exit_code` 返回 126 ->
         * 上层按 `126 => SANDBOX_DENIED` 判定 -> **把命令失败误报成沙箱拒绝**。
         *
         * 〔★★★ 后果〕上层会以为「策略拒绝」-> 可能去降级策略/改配置 ->
         * 而实际只是**命令自己退出了 126**。
         */
        let c = classify_exit(126, false);
        assert_eq!(c.code, 126, "★★ 退出码保持原样（兼容）");
        assert!(!c.denied, "★★★★★ 命令自己 exit 126 -> **不是**沙箱拒绝");
        assert!(!c.sandbox_fault, "★★★★ 也不是沙箱失败");
        assert!(c.is_command_result(), "★★★★ 应视为命令结果");
    }

    #[test]
    fn command_exit_125_is_not_sandbox_fault() {
        /* ★★★★★ 同理：命令 `exit 125` 不是沙箱失败。 */
        let c = classify_exit(125, false);
        assert_eq!(c.code, 125);
        assert!(!c.sandbox_fault, "★★★★★ 命令自己 exit 125 -> **不是**沙箱失败");
        assert!(!c.denied);
        assert!(c.is_command_result());
    }

    #[test]
    fn sandbox_exit_126_is_denied() {
        /* ★★★★ 沙箱自己产生 126 -> 才是拒绝。 */
        let c = classify_exit(126, true);
        assert_eq!(c.code, 126);
        assert!(c.denied, "★★★ 沙箱产生 126 -> 是拒绝");
        assert!(!c.sandbox_fault);
        assert!(!c.is_command_result(), "★★★ 不是命令结果");
    }

    #[test]
    fn sandbox_exit_125_is_fault() {
        /* ★★★★ 沙箱自己产生 125 -> 沙箱失败。 */
        let c = classify_exit(125, true);
        assert_eq!(c.code, 125);
        assert!(c.sandbox_fault);
        assert!(!c.denied);
        assert!(!c.is_command_result());
    }

    #[test]
    fn same_number_different_meaning_by_origin() {
        /*
         * ★★★★★ **同一个数字，两种含义** —— 这正是本项修复的要害。
         *
         * 〔★★★ 12 与 5 无关，只是把两个来源并排看〕
         */
        let from_cmd = classify_exit(126, false);
        let from_sb = classify_exit(126, true);

        assert_eq!(from_cmd.code, from_sb.code, "★★ 数字相同");
        assert_ne!(
            from_cmd.denied, from_sb.denied,
            "★★★★★ 但语义不同 —— 来源决定语义"
        );
    }

    /* ──────────────────────────────────────────────────────────
     * 普通退出码
     * ────────────────────────────────────────────────────────── */

    #[test]
    fn zero_is_success() {
        /* ★★★ 0 -> 命令成功，不是沙箱问题。 */
        let c = classify_exit(0, false);
        assert_eq!(c.code, 0);
        assert!(c.is_command_result());

        let s = classify_exit(0, true);
        assert!(!s.sandbox_fault, "★★ 0 不是沙箱失败");
        assert!(!s.denied);
    }

    #[test]
    fn ordinary_codes_pass_through() {
        /* ★★★ 普通码原样透出（兼容）。 */
        for code in [1u32, 2, 42, 100, 124, 127, 255] {
            assert_eq!(classify_exit(code, false).code, code as u8, "code {code}");
        }
    }

    #[test]
    fn out_of_u8_range_normalizes_to_1() {
        /*
         * ★★★★ 超出 u8 -> 归一成 1（不是截断成 0）。
         *
         * 〔★★★★ 为什么〕Windows 退出码是 u32 ->
         * 直接 `as u8` 会**静默丢高位**（`0x100` -> 0 -> 看起来像成功！）。
         * **归一成 1 更诚实**。
         */
        assert_eq!(classify_exit(256, false).code, 1, "★★★ 256 -> 1（不是 0）");
        assert_eq!(classify_exit(0x100, false).code, 1, "★★★★ 0x100 不能变成 0");
        assert_eq!(classify_exit(u32::MAX, false).code, 1);
    }

    #[test]
    fn sandbox_fault_only_for_125() {
        /*
         * ★★★★ 只有 125 是 sandbox_fault（不是 126，也不是其它）。
         *
         * 〔★★★★ 为什么分开〕125 = 沙箱坏了；126 = 策略拒绝 ->
         * 上层的处置不同（前者重试/降级，后者改策略）。
         */
        for code in [0u32, 1, 124, 126, 127, 255] {
            let c = classify_exit(code, true);
            assert!(!c.sandbox_fault, "★★★ {code} 不应是 sandbox_fault");
        }
        assert!(classify_exit(125, true).sandbox_fault);
    }

    #[test]
    fn denied_only_for_126() {
        /* ★★★★ 只有 126 是 denied。 */
        for code in [0u32, 1, 125, 127, 255] {
            let c = classify_exit(code, true);
            assert!(!c.denied, "★★★ {code} 不应是 denied");
        }
        assert!(classify_exit(126, true).denied);
    }

    /* ──────────────────────────────────────────────────────────
     * map_spawn_failure（启动失败，不是命令退出）
     * ────────────────────────────────────────────────────────── */

    #[test]
    fn spawn_access_denied_maps_to_denied() {
        /*
         * ★★★★★ 启动时 `ERROR_ACCESS_DENIED`(5) -> **沙箱拒绝**。
         *
         * 〔★★★ 关键区分〕这是**命令还没跑起来**（启动失败）->
         * 确实是沙箱语义 -> 映射到 126 正确。
         * 对照：命令跑起来后自己 `exit 5` -> `classify_exit(5, false)` ->
         * `denied = false` -> **不会被误判**。
         */
        let c = map_spawn_failure(5);
        assert_eq!(c.code, EXIT_SANDBOX_DENIED);
        assert!(c.denied, "★★★★ 启动被拒 -> denied");
        assert!(!c.sandbox_fault);
    }

    #[test]
    fn spawn_other_errors_map_to_fault() {
        /* ★★★★ 其它启动失败 -> 沙箱自身失败。 */
        for win32 in [2u32, 3, 87, 123, 225, 0x80070002] {
            let c = map_spawn_failure(win32);
            assert_eq!(c.code, EXIT_SANDBOX_FAILED, "win32 {win32}");
            assert!(c.sandbox_fault, "★★★★ win32 {win32} -> sandbox_fault");
            assert!(!c.denied);
        }
    }

    #[test]
    fn spawn_failure_vs_command_exit_are_distinct() {
        /*
         * ★★★★★ **本项最关键的对照**：
         * · 启动失败（win32=5）         -> denied = true
         * · 命令跑起来后自己 exit 5     -> denied = false
         * **同一个数字 5，两种含义**。
         */
        let spawn_fail = map_spawn_failure(5);
        let cmd_exit5 = classify_exit(5, false);

        assert!(spawn_fail.denied, "★★★★ 启动被拒 -> denied");
        assert!(!cmd_exit5.denied, "★★★★★ 命令 exit 5 -> **不是** denied");
        assert_eq!(spawn_fail.code, EXIT_SANDBOX_DENIED);
        assert_eq!(cmd_exit5.code, 5, "★★★ 命令的 5 原样透出");
    }

    #[test]
    fn constants_match_design_doc() {
        /*
         * ★★★★ 常量必须与 `docs/permission-sandbox-design.md:2141-2142` 一致：
         * ```text
         * 125   沙箱自身失败（SandboxFailed）
         * 126   被沙箱拒绝（SandboxDenied）
         * ```
         */
        assert_eq!(EXIT_SANDBOX_FAILED, 125, "design.md:2141");
        assert_eq!(EXIT_SANDBOX_DENIED, 126, "design.md:2142");
        assert_ne!(EXIT_SANDBOX_FAILED, EXIT_SANDBOX_DENIED);
    }

    #[test]
    fn is_command_result_covers_all_ordinary_codes() {
        /* ★★★ 普通码全部 is_command_result。 */
        for code in [0u32, 1, 2, 42, 124, 127, 200, 255] {
            assert!(
                classify_exit(code, false).is_command_result(),
                "★★★ 命令 {code} 应是命令结果"
            );
        }
    }
}