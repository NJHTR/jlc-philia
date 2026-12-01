//! P4：控制台事件处理（stdio 接管的核心缺口）。
//!
//! 〔为什么这个模块存在〕
//! 我方 `main.rs` 用 `STARTF_USESTDHANDLES` + `GetStdHandle` 继承父进程句柄 ——
//! **stdio 方式本身是对的，不需要改**（实测见设计文档 §九）。
//!
//! 但有一个**真实缺口**：`SetConsoleCtrlHandler` = 0 次。
//! 若用户在控制台按 Ctrl+C：
//!   ① 控制台把 CTRL_C_EVENT 发给**该控制台上的所有进程**（沙箱 exe 与子进程都收到）
//!   ② 沙箱 exe 若无 handler → **默认终止**
//!   ③ 沙箱 exe 死了 → **PID 树清理不执行、退出码回传不了**
//!
//! → 必须让沙箱 exe **忽略自己的 Ctrl+C**。
//!
//! 〔源码依据〕
//! dsh-git/packages/sandbox/sandbox-windows-acl/src/runner.ts:135-140
//! ```ts
//! // Ignore this process's own CTRL+C: the confined child (same console) keeps
//! // handling its own; the runner must survive to revoke grants and mirror the
//! // child's exit code.
//! if (api.setConsoleCtrlHandler(null, 1) === 0) {
//!   fail(`SetConsoleCtrlHandler failed (Win32 ${api.getLastError()})`)
//! }
//! ```
//!
//! 〔DSH 的注释说明了三个理由〕
//!   ① 子进程在**同一控制台** → 它自己会收到并处理（那是用户意图）
//!   ② runner 必须**活下来**才能撤销授权（`dispose()`）
//!   ③ runner 要**镜像子进程的退出码**（若被 Ctrl+C 杀掉就拿不到）
//!
//! 〔为什么在本进程忽略而不是"转发"〕
//! 控制台事件是**广播**的 —— 不需要转发，子进程自己会收到。
//! 我们要做的只是「自己不因此而死」。
//!
//! 〔为什么这是安全的〕
//! 忽略本进程的 Ctrl+C **不影响子进程**收到它。
//! 用户按 Ctrl+C 的意图（终止沙箱里的程序）仍然实现。

use windows::Win32::Foundation::BOOL;
use windows::Win32::System::Console::{
    CTRL_C_EVENT, GenerateConsoleCtrlEvent, PHANDLER_ROUTINE, SetConsoleCtrlHandler,
};

/// 进程对 Ctrl+C 的处理状态。
///
/// 〔为什么要记录状态〕
/// `SetConsoleCtrlHandler(None, TRUE)` 是**进程级**设置。
/// 若重复调用（TRUE 两次）→ 仍是忽略（幂等）。
/// 但若有人调用 `(None, FALSE)` → 恢复默认行为（会被 Ctrl+C 杀掉）。
///
/// → 用 RAII 记录「我们忽略过」，Drop 时**不自动恢复**
///   （因为恢复默认会让进程在后续 Ctrl+C 时死掉，那通常不是我们想要的）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CtrlCGuard {
    installed: bool,
}

impl CtrlCGuard {
    /// 是否成功安装（即当前进程忽略 Ctrl+C）。
    pub fn is_installed(&self) -> bool {
        self.installed
    }
}

/// 让本进程忽略 Ctrl+C。
///
/// 来源：DSH `runner.ts:135-140`（`setConsoleCtrlHandler(null, 1)`）
///
/// 〔为什么失败要报错而不是静默继续〕
/// 若安装失败 → 进程仍会在 Ctrl+C 时被杀 → PID 树清理不执行、
/// 退出码丢失 → **用户看到"命令莫名失败"但没有任何线索**。
/// DSH 也是 `fail(...)`。
///
/// 〔为什么用 `None` 作为 handlerroutine〕
/// Win32 语义：`SetConsoleCtrlHandler(NULL, TRUE)` 表示
/// 「把**调用进程**加入"忽略 Ctrl+C"的名单」。
/// 那个 NULL 不是"没有 handler"，而是"不注册 handler，只改忽略标志"。
/// → windows crate 的 `PHANDLER_ROUTINE` 是 Option<fn>，传 `None` 即 NULL。
pub fn ignore_console_ctrl_c() -> Result<CtrlCGuard, String> {
    unsafe {
        SetConsoleCtrlHandler(None, BOOL(1))
            .map_err(|e| format!("SetConsoleCtrlHandler(NULL, TRUE) 失败: {e}"))?;
    }
    eprintln!("jlc-sandbox-note: 已忽略本进程的 Ctrl+C（子进程仍会收到）");
    Ok(CtrlCGuard { installed: true })
}

/// 恢复默认 Ctrl+C 处理（**仅测试/特殊场景用**）。
///
/// 〔为什么默认不用〕
/// 恢复后进程会在 Ctrl+C 时被杀 → 清理逻辑不执行。
/// 只在「确定不再需要清理」时调用。
pub fn restore_default_ctrl_c(guard: CtrlCGuard) -> Result<(), String> {
    if !guard.installed {
        return Ok(());
    }
    unsafe {
        SetConsoleCtrlHandler(None, BOOL(0))
            .map_err(|e| format!("SetConsoleCtrlHandler(NULL, FALSE) 失败: {e}"))?;
    }
    Ok(())
}

/// 给指定进程组发 Ctrl+C（**不是**本进程处置的一部分，供将来使用）。
///
/// 〔为什么保留这个函数〕
/// codex 的 `stdio_bridge.rs` 在收到 Ctrl+C 时会 `session.request_terminate()`。
/// 我方若将来需要「主动终止沙箱子进程树」，需要这个能力。
///
/// 〔为什么现在不接线〕
/// 当前架构里子进程自己会收到控制台的 Ctrl+C（同一控制台），
/// 不需要我们转发。→ INCONCLUSIVE：若将来改成「沙箱进程独立控制台」，则必须接线。
pub fn send_ctrl_c_to_process_group(process_group_id: u32) -> Result<(), String> {
    unsafe {
        GenerateConsoleCtrlEvent(CTRL_C_EVENT, process_group_id)
            .map_err(|e| format!("GenerateConsoleCtrlEvent(CTRL_C_EVENT, {process_group_id}) 失败: {e}"))
    }
}

/* ────────────────────────────────────────────────────────────
 * stdio 句柄继承的核实（我方现有做法，不做改动但要钉住语义）
 * ──────────────────────────────────────────────────────────── */

/// 我方 stdio 策略：**继承**父进程句柄，不建管道、不做转发。
///
/// 〔为什么不做转发（对照 codex 的 117 行转发桥）〕
/// codex 是**终端程序**：它的 stdin 是控制台，需要把用户输入转发给沙箱子进程，
/// 再把子进程输出写回控制台 → 需要双向转发桥。
///
/// 我方是**非交互式 spawn + 捕获**：调用方（node）已经建好管道，
/// 沙箱 exe 继承自己的 stdio 给子进程 → **字节直接流到 node 的管道**。
/// → 零拷贝、零转发线程、零延迟。
///
/// 〔实测依据（设计文档 §九）〕
///   ① 不挂死：孙进程持管道时 0.1 秒返回
///   ② 孙进程输出未被捕获（2 秒后才写的内容丢了）
///   ③ ★决定性对照：**纯 Node 的 `exit` 与 `close` 差 0.00 秒**
///      → 我方用 `on('close')` 等价于 `on('exit')`，是安全的
///      → 孙进程输出丢失是 **Node 共性行为**，不是我们的 bug
///
/// 〔为什么这是正确行为〕
/// 若捕获后台进程的后续输出 → 命令**永远不会返回**。
///
/// 〔codex 的 5 秒 drain 超时为什么我们不需要〕
/// codex 需要它是因为它的输出来自 tokio channel，channel 可能不关闭。
/// 我们的输出是 Node 的 pipe，由 Node 自己关闭 → **没有这个风险**。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StdioStrategy {
    /// 继承父进程 stdio（我方当前做法）。
    Inherit,
    /// 建管道并由本进程转发（codex 的做法，我方不用）。
    ForwardThroughPipes,
}

/// 我方选定的 stdio 策略。
///
/// 这个常量不是"配置项"，而是**设计决定的固化** ——
/// 若将来要改成转发桥，必须同时：
///   · 实现两个转发线程（117 行级别）
///   · 加 drain 超时
///   · 重新测「孙进程持管道」行为
pub const OUR_STDIO_STRATEGY: StdioStrategy = StdioStrategy::Inherit;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ignore_ctrl_c_succeeds() {
        /*
         * 〔注意〕这是**进程级**副作用 —— 一旦调用，本测试进程后续就不会
         * 因 Ctrl+C 而死。测试进程本来就是短命的，无影响。
         *
         * 〔幂等性〕重复调用应仍成功（TRUE 两次仍是忽略）。
         */
        let g1 = ignore_console_ctrl_c().expect("第一次应成功");
        assert!(g1.is_installed());

        let g2 = ignore_console_ctrl_c().expect("第二次应仍成功（幂等）");
        assert!(g2.is_installed());
    }

    #[test]
    fn restore_then_ignore_again_works() {
        let g = ignore_console_ctrl_c().expect("应成功");
        restore_default_ctrl_c(g).expect("恢复应成功");
        /* 恢复后再忽略 */
        let g2 = ignore_console_ctrl_c().expect("再次忽略应成功");
        assert!(g2.is_installed());
        /* 最后恢复，避免影响其它测试 */
        let _ = restore_default_ctrl_c(g2);
    }

    #[test]
    fn restore_on_uninstalled_guard_is_noop() {
        let g = CtrlCGuard { installed: false };
        assert!(restore_default_ctrl_c(g).is_ok(), "未安装时恢复应是 no-op");
    }

    #[test]
    fn stdio_strategy_is_inherit() {
        /*
         * 钉住设计决定。若有人改成 ForwardThroughPipes，
         * 必须同步看注释里的三条要求（转发线程/drain 超时/重测孙进程行为）。
         */
        assert_eq!(
            OUR_STDIO_STRATEGY,
            StdioStrategy::Inherit,
            "★ 我方 stdio 策略必须是继承（实测证明转发桥不需要）"
        );
    }

    #[test]
    fn ctrl_c_event_constant_is_zero() {
        /* CTRL_C_EVENT = 0（Win32 约定） */
        assert_eq!(CTRL_C_EVENT, 0);
    }

    #[test]
    fn send_ctrl_c_to_invalid_group_does_not_panic() {
        /*
         * 用不存在的进程组（0 表示"当前进程组"，但这里用一个极大值）。
         * 期望：返回 Err（不 panic）。
         *
         * 〔为什么测这个〕
         * 验证我们不 panic —— 将来若接线，失败要被处理而不是崩。
         */
        let r = send_ctrl_c_to_process_group(u32::MAX);
        assert!(r.is_err(), "给不存在的进程组发 Ctrl+C 应返回 Err");
    }
}
