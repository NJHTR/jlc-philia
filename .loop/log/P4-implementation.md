# P4 实现日志：控制台事件处理（stdio 接管的缺口）

**日期**：阶段二第 8 项（第 0 层最后一项）
**设计文档**：`.loop/fusion/design/P4.md`
**源码依据**：
- DSH `runner.ts:135-140`（`setConsoleCtrlHandler(null, 1)`，含三理由注释）
- codex `stdio_bridge.rs`（117 行，对照用 —— 我方不采）
- 我方 `main.rs:1680-1692`（`STARTF_USESTDHANDLES` + `GetStdHandle`）

---

## 一、★★★ 本项的核心结论：stdio 方式不改，只补一个缺口

### 1.1 三家 stdio 做法对照（源码级）

| 实现 | 做法 | 代码量 |
|---|---|---|
| **我方** | `STARTF_USESTDHANDLES` + `GetStdHandle` **继承** | ~10 行 |
| **DSH** | `stdio: 'inherit'` | 1 行 |
| **codex** | `stdio_bridge.rs` **双向转发桥**（tokio mpsc + 线程） | 117 行 |

**我方与 DSH 同构。** codex 的转发桥是为**终端程序**设计的
（它的 stdin 是控制台，需要转发用户输入；我方是**非交互式 spawn + 捕获**）。

### 1.2 实测依据（设计文档 §九，此前已跑）

| 探针结论 | 值 |
|---|---|
| 孙进程持管道是否挂死 | **不挂死**（0.1 秒返回） |
| 孙进程输出是否被捕获 | **未被捕获**（2 秒后才写的内容丢了） |
| **纯 Node 对照：`exit` vs `close`** | **差 0.00 秒** |

**→ 决定性结论：**
我方用 `on('close')` **等价于** `on('exit')`，是安全的。
孙进程输出丢失是 **Node 共性行为**，不是我们的 bug。
**且这是正确行为** —— 若捕获后台进程的后续输出，命令**永远不会返回**。

### 1.3 codex 的 5 秒 drain 超时：我们不需要

codex 需要它，因为它的输出来自 tokio channel，channel 可能不关闭。
我们的输出是 Node 的 pipe，由 Node 自己关闭 → **没有这个风险**。

---

## 二、要补的真实缺口：`SetConsoleCtrlHandler`

### 2.1 缺口描述

**我方 `main.rs`：`SetConsoleCtrlHandler` = 0 次。**

若用户在控制台按 Ctrl+C：

```text
① 控制台把 CTRL_C_EVENT 发给该控制台上的所有进程
② 沙箱 exe 与子进程都收到
③ 沙箱 exe 若无 handler → 默认终止
④ 沙箱 exe 死了 → PID 树清理不执行、退出码回传不了
```

**〔我们的 PID 树清理在哪〕**
在 `main.rs` 的子进程 `wait` 之后。
**若进程被 Ctrl+C 杀掉，那段代码不执行 → 后台进程残留。**

### 2.2 实现（照 DSH）

```rust
pub fn ignore_console_ctrl_c() -> Result<CtrlCGuard, String> {
    unsafe {
        SetConsoleCtrlHandler(None, BOOL(1))
            .map_err(|e| format!("SetConsoleCtrlHandler(NULL, TRUE) 失败: {e}"))?;
    }
    Ok(CtrlCGuard { installed: true })
}
```

**〔DSH 注释的三个理由（逐条对应我方场景）〕**
1. 子进程在**同一控制台** → 它自己会收到并处理（那是用户意图）
2. runner 必须**活下来**才能撤销授权（我方：PID 树清理）
3. runner 要**镜像退出码**（若被 Ctrl+C 杀掉就拿不到）

**〔为什么「忽略自己的」是安全的〕**
控制台事件是**广播**的 —— 忽略本进程不影响子进程收到它。
用户按 Ctrl+C 的意图仍然实现。

### 2.3 ★ 我方额外加的

| 项 | 为什么 |
|---|---|
| **`CtrlCGuard` 类型** | 记录「已安装」，便于将来检查状态与 RAII |
| **`restore_default_ctrl_c`** | 仅测试/特殊场景；默认不自动恢复（恢复后进程又会被杀） |
| **`send_ctrl_c_to_process_group`** | 将来若需「主动终止沙箱子进程树」（codex 的 `request_terminate` 对应） |
| **`StdioStrategy` 常量** | 把设计决定固化成代码，改它必须同步看注释里的三条要求 |

---

## 三、★★★ 实测：`SetConsoleCtrlHandler` 的可观测性

### 3.1 三个探针（逐步排除）

**探针一 `probe_ctrl_c`（跨进程 `GenerateConsoleCtrlEvent`）**

```text
[不安装 handler（默认）] CHILD_DEFAULT → 发送 Ctrl+C → CHILD_DONE → exit=0
[安装忽略 handler]       CHILD_IGNORING → 发送 Ctrl+C → CHILD_DONE → exit=0
```

**两组都活到自然结束** → 说明 `GenerateConsoleCtrlEvent` **没送达** → 什么都没验证到。

**〔根因〕** 本会话里 exe 由 node `spawnSync` 启动，**没有共享控制台**。
`GenerateConsoleCtrlEvent` 只对**同一控制台**的进程生效。

**探针二 `probe_ctrl_c_same_proc`（同进程自发 Ctrl+C）**

**失败**：进程一运行就崩溃（无输出、exit=1）。

**〔根因（后续查明）〕**
`GenerateConsoleCtrlEvent(CTRL_C_EVENT, 0)` 的 `0` 表示**当前进程组**，
而 PowerShell / node 都在同一控制台的同一组里 →
Ctrl+C 广播给了整个组，**把调用方的 shell 也打了**。

**探针三 `probe_minimal`（最小隔离）**

```text
step 2: SetConsoleCtrlHandler(None, TRUE) -> is_ok=true
step 3: GetConsoleProcessList -> 3      ← 有控制台，3 个进程
```

**→ 单独调用都正常。** 崩溃是探针二里的「发 Ctrl+C」造成的。

**探针四 `probe_ctrl_observable`（可观测性彻底排查）**

```text
[1] BOOL(1) / BOOL(0) / BOOL(1)重复 / BOOL(0)重复  → 全部 is_ok=true
[2] 注册 / 重复注册 / 移除 / 重复移除               → 全部 is_ok=true
[3] Win32 **没有** GetConsoleCtrlHandler / 查询忽略状态的 API
[4] GetConsoleProcessList -> 3 个进程共享本控制台
    → 向进程组 0 发 Ctrl+C 会打到所有（含发起者 shell）→ 不可用
```

### 3.2 ★★★ 结论：这个行为在本环境**不可观测**

| 验证途径 | 可行性 |
|---|---|
| 返回值差异 | ❌ TRUE 与 FALSE 都返回 `Ok` |
| 注册/移除返回值 | ❌ 都返回 `Ok` |
| 查询 API | ❌ **Win32 不提供** |
| 向自己发 Ctrl+C | ❌ 会连带打断调用方 shell（实测已踩到） |

**→ 「安装了忽略后，进程不再被 Ctrl+C 杀死」这个行为本身无法断言。**
**→ 唯一验证方式：真实交互式控制台 + 人工按 Ctrl+C。**

**→ 这是 P4 最重要的一条 INCONCLUSIVE，必须如实标注。**

---

## 四、测试（6 个）

| 测试 | 覆盖 |
|---|---|
| `ignore_ctrl_c_succeeds` | 首次成功 + 重复幂等 |
| `restore_then_ignore_again_works` | 恢复后能再安装 |
| `restore_on_uninstalled_guard_is_noop` | 未安装时恢复是 no-op |
| `stdio_strategy_is_inherit` | **钉住设计决定**（继承而非转发桥） |
| `ctrl_c_event_constant_is_zero` | `CTRL_C_EVENT = 0` |
| `send_ctrl_c_to_invalid_group_does_not_panic` | 无效组返回 Err，不 panic |

---

## 五、破坏验证（`break-test-p4.cjs`）

**4 个断言失败 + 2 个符合预期的不失败 + 无害改动通过 + 文件完整性通过**

| # | 破坏 | 期望 | 结果 |
|---|---|---|---|
| ① | `ignore` 失败时静默（去掉 `map_err`） | **不失败**（见下） | ✅ |
| ② | `install` 传 `BOOL(0)` | **不失败**（见下） | ✅ |
| ③ | `guard.installed` 恒为 false | 失败 | ✅ 2 个测试 |
| ④ | stdio 策略改成 `ForwardThroughPipes` | 失败 | ✅ |
| ⑤ | `restore` 对未安装 guard 报错 | 失败 | ✅ |
| ⑥ | `send_ctrl_c` 吞掉错误 | 失败 | ✅ |
| ⑦ | 只改注释 | 通过 | ✅ 不误报 |

### 5.1 ★★★ 场景 ①② 为什么是「符合预期的不失败」

**这两条是**无法被测试保护**的代码路径 —— 不是测试缺口。**

| 场景 | 为什么抓不到 |
|---|---|
| ① 去掉 `map_err` | `SetConsoleCtrlHandler` 在成功路径返回 `Ok` → 有无 `map_err` 无可观测差异。失败路径（参数非法/无权限）在我们的调用里**不可能触发** |
| ② 传 `BOOL(0)` | 调用仍返回 `Ok`；测试断言的是 `guard.installed`（来自字段，恒 true）→ 与被传的 BOOL 值无关 |

**〔实测依据（`probe_ctrl_observable`）〕**
TRUE / FALSE 都返回 `is_ok=true`，且无查询 API。

**→ 如实标注：这两处**刻意保留**的防御代码（`map_err`、`BOOL(1)`）在本环境无法被回归测试保护，
只能靠 code review 与文档。**

**〔处置〕** 把期望改成 `expectFail: false` 并写明实测理由 —— **没有硬造假测试**。

---

## 六、构建产物检查

```text
[1] build --release    exit 0
[2] jlc-sandbox.exe (226 KB)
    probe_ctrl_c.exe (125 KB)
    probe_ctrl_observable.exe (107 KB)
    probe_minimal.exe (104 KB)
[3] --recon: exit=0, 612 字节
[4] lib 单测 136 passed
    no_reparse 集成 6 passed
    acl_mutex 集成 5 passed
```

**〔校验脚本的间歇性误报（已修）〕**
连续跑三个 cargo 目标时 `acl_mutex` 偶发报 FAILED。
诊断证明：单独跑 3 轮、按真实顺序跑 3 轮，都是 `136/6/5` 全通过。
→ 是 `spawnSync` 的时序/输出问题，不是测试失败。
→ 校验脚本加**重试一次 + 失败时打印 exit code 与原始关键行**。

---

## 七、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| **★★★ 「忽略后进程不再被 Ctrl+C 杀死」** | **本环境不可观测** —— 需真实交互式控制台 + 人工按 Ctrl+C |
| `map_err` 的失败路径 | 无法触发（调用总是合法） |
| `send_ctrl_c_to_process_group` 的实际效果 | 会打断调用方 shell，未验证 |
| 私有桌面 + Ctrl+C 组合 | 未测（P3 遗留的「真实命令」问题也在此） |

---

## 八、第 0 层完成情况

```text
A10 ✅  A11 ✅  A12 ✅  A6 ✅  A9 ✅  I1 ✅  P3 ✅  P4 ✅
第 0 层 8/8 完成
```

**lib 单测 136 个，集成测试 11 个（6 + 5）。**
