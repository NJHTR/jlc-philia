# 取消令牌实现日志（codex `lib.rs:21-46` + `:626-646`）

**日期**：阶段二第 69 项（codex 有而我方缺失的功能）
**源码依据**：`codex-rs/windows-sandbox-rs/src/lib.rs`
- **`:21-46`**（`WindowsSandboxCancellationToken` 完整定义）
  - `:22`（`#[derive(Clone)]`）
  - `:24`（`Arc<dyn Fn() -> bool + Send + Sync>`）
  - `:29-33`（`new`）
  - `:36-38`（`is_cancelled`）
  - `:41-46`（**手写 `Debug`**，`finish_non_exhaustive`）
- **`:605-609`**（`enum WaitOutcome { Exited, TimedOut, Cancelled }`）
- **`:611-647`**（`wait_for_process`）
  - `:616-623`（**无取消令牌**分支：单次 `WaitForSingleObject`）
  - **`:626`**（`deadline = timeout_ms.map(...)`）
  - **`:628-630`**（★ 先检查取消 → `Cancelled`）
  - **`:631-640`**（算 `min(remaining, 50ms)`；`None` → `50`）
  - **`:642-644`**（`WAIT_TIMEOUT` → **`continue`**）
  - `:645`（其它 → `Exited`）
- `:874-883`（超时/取消后**不取退出码** + **终止进程树**）

---

## 一、★★★★★ 为什么需要取消令牌（而不是只靠超时）

**〔★★★ 场景〕** 用户按 Ctrl+C / 上层要关闭 → 需要**立即停止等待**。

**〔★★★★★ 但 `WaitForSingleObject(process, INFINITE)` 会一直阻塞〕**
取消标志在外面设置，**等待方看不到** → **取消永远不会生效**。

**→ 必须把等待切成小片（50ms），每片之间检查取消。**

---

## 二、★★★★★ 令牌的设计：回调式，不是标志位

```rust
#[derive(Clone)]
pub struct CancellationToken {
    is_cancelled: Arc<dyn Fn() -> bool + Send + Sync>,
}
```

**〔★★★★★ 为什么用回调〕**
让调用方提供**任意判断逻辑**：
- 检查原子标志（最常见）
- 检查外部信号 / 数据库状态
- 组合多个条件（标志 || 超时 || 父进程退出）

**→ 库不需要知道「取消从哪来」，只问「该不该取消」。**

**〔★★★ 为什么必须 `Send + Sync`〕**
令牌要跨线程传给等待方 → 回调必须线程安全。

**〔★★ 为什么 `Clone`〕** `Arc` 让克隆廉价，多处可持有。

### 2.1 三个便捷构造

| 方法 | 用途 |
|---|---|
| `new(f)` | 任意判断函数（照 codex `:29-33`） |
| **`from_flag(Arc<AtomicBool>)`** | 最常见用法 —— **我方新增的便利方法** |
| **`never()`** | 「不需要取消」的场景 —— **我方新增** |

**〔★★ `from_flag` 必须**实时**读取，不能快照〕**
`Self::new(move || flag.load(...))` ✅
若写成 `let now = flag.load(...); Self::new(move || now)` → **快照，永远看不到后续置位**。

### 2.2 ★★★★ 手写 `Debug`（照 codex `:41-46`）

**〔为什么不能 `derive`〕**
`dyn Fn()` **没有** `Debug` 实现 → `derive(Debug)` 会编译失败。

**〔codex 的写法〕**
```rust
f.debug_struct("WindowsSandboxCancellationToken")
    .finish_non_exhaustive()
```

**〔★ 我照抄（只改类型名）。〕**

---

## 三、★★★★★ `wait_exit_cancellable` 的三个关键设计

### 3.1 ★★★★★ 必须分片轮询

```rust
loop {
    if token.is_cancelled() { return Ok(Cancelled); }     // ① 先检查

    let wait_ms = match deadline {
        Some(d) => {
            let remaining = d.saturating_duration_since(Instant::now());
            if remaining.is_zero() { return Ok(TimedOut); }
            remaining.min(Duration::from_millis(50)).as_millis() as u32   // ★ min(剩余, 50)
        }
        None => 50,                                                      // ★ 无限也要分片
    };

    let res = WaitForSingleObject(h, wait_ms);
    if res == WAIT_TIMEOUT { continue; }                 // ② 这片超时 → 继续
    ... 取退出码 ...
}
```

**〔★★★★ 什么时候 `None => 50` 而不是 `INFINITE`〕**
无限等待**也必须分片** → 否则取消永远不生效。

### 3.2 ★★★★ 先检查取消**再**等待（照 codex `:628`）

**〔为什么〕** 若进入循环前已被取消 → **立即返回**，不浪费一个 50ms 片。

### 3.3 ★★★ 边界：`as_millis()` 截断成 0 → busy loop

**〔问题〕** 若剩余 < 1ms → `wait_ms == 0` → `WaitForSingleObject(h, 0)` = **立即返回** → **空转**（浪费 CPU）。

**〔★★ 修法（我方新增的保护）〕**
```rust
let wait_ms = wait_ms.max(1);
```

**〔★★★★ 这是 codex 没处理的一个边界 —— 我方补上。〕**

---

## 四、★★★★★ `WaitExitOutcome`：三个变体

```rust
pub enum WaitExitOutcome {
    Exited { code: i32 },
    TimedOut,
    Cancelled,
}
```

**〔★★★★★ 为什么 `Cancelled` 必须独立〕**
- `TimedOut` —— 进程太慢 → **调用方可能想延长超时重试**
- `Cancelled` —— **用户主动要求停止** → **绝不该重试**

**〔★★ 合并成一个变体会让调用方做出错误决策。〕**

**〔★★★★ `needs_termination()`（照 codex `:883`）〕**
```rust
pub fn needs_termination(&self) -> bool {
    matches!(self, Self::TimedOut | Self::Cancelled)
}
```
**两种情况进程都还在运行 → 若不终止 → 孤儿进程。**

---

## 五、测试（1086 个，新增 11 个）

| 测试 | 覆盖 |
|---|---|
| `cancel_slice_constant_matches_codex` | ★ `50` 精确 |
| `cancel_token_never_is_not_cancelled` | `never()` |
| **`cancel_token_from_flag_tracks_atomic`** | ★★★ **实时反映**（不是快照） |
| `cancel_token_is_cloneable_and_shares_state` | Clone 共享 Arc |
| `cancel_token_custom_predicate_works` | ★★★★★ **任意谓词**（回调式的价值） |
| `cancel_token_debug_is_available` | 手写 Debug |
| **`wait_exit_outcome_variants_are_distinct`** | ★★★★★ 超时≠取消 |
| **★★★★★ `wait_exit_cancellable_returns_cancelled_immediately`** | 已取消 → **<40ms 返回** |
| **★★★★★ `wait_exit_cancellable_cancels_while_waiting`** | **100ms 后取消 → <2s 返回（不等 10 秒）** |
| **★★★★ `wait_exit_cancellable_still_honors_timeout`** | 取消改造没破坏超时 |
| **★★★ `wait_exit_cancellable_returns_exit_code`** | 成功路径仍返回退出码 |

### 5.1 ★★★★★ 最关键的测试

```rust
let flag = Arc::new(AtomicBool::new(false));
let token = CancellationToken::from_flag(flag.clone());

// 100ms 后置位取消
thread::spawn(move || {
    thread::sleep(Duration::from_millis(100));
    flag2.store(true, SeqCst);
});

let start = Instant::now();
let out = sess.wait_exit_cancellable(None, &token);   // 进程跑 10 秒
let elapsed = start.elapsed();

assert_eq!(out.unwrap(), WaitExitOutcome::Cancelled);
assert!(elapsed < Duration::from_secs(2),
    "取消必须在片长附近生效，**不能等进程跑完 10 秒**");
```

**〔★★★★ 若没有分片轮询 → 这个测试会挂 10 秒 → 失败。〕**

---

## 六、★★★★★ 一个严重事故（本轮）

### 6.1 我把 190 KB 源文件清空了

**〔错误代码〕**
```js
lines.splice(0, lines.length);   // ← 清空整个文件！
t = lines.join('');
// ... 只写入新块
```

**〔★★★★★ 为什么没被发现〕**
新块恰好能**独立编译** → `cargo build` 通过 →
**只有后续脚本找不到 `#[cfg(test)]` 时才暴露。**

**〔★★ 发现过程〕** 下一个脚本报 `TypeError: Cannot read properties of undefined` →
检查发现文件只有 4 KB（原 186 KB）。

**〔★★★★ 恢复〕** `git checkout -- sandbox/src/ipc_pipe.rs` → 190,800 字节 → 1075 测试全过。

### 6.2 ★★★★★ 必须加的保护（已落地）

**〔任何写源文件的脚本都必须：〕**

```js
const orig = fs.readFileSync(p, 'utf8');
const origSize = Buffer.byteLength(orig, 'utf8');

// ... 构造新内容 t ...

// ★ ① 大小断言（防清空）
if (newSize < origSize * 0.95) {
    console.log('FAIL: 新内容 < 原内容的 95% -> 拒绝写入');
    process.exit(1);
}

// ★ ② 关键标记断言（防丢函数）
for (const marker of ['pub fn orchestrate(', '#[cfg(test)]', ...]) {
    if (!t.includes(marker)) { console.log('FAIL: 丢失 ' + marker); process.exit(1); }
}

// ★ ③ 写入后立即读回校验
fs.writeFileSync(p, t, 'utf8');
const back = fs.readFileSync(p, 'utf8');
if (Buffer.byteLength(back, 'utf8') !== newSize) { console.log('MISMATCH'); process.exit(1); }
```

**〔★★★★★ 这是本轮最重要的工程教训。〕**

---

## 七、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| **★★★ 取消令牌未接入 `handshake` / `recv`** | ⚠️ 只接入了 `wait_exit` |
| **★★★ `wait_exit_cancellable` 无生产调用方** | ⚠️ 同前 |
| **★★ `TimedOut` 与 `Cancelled` 的终止逻辑未接** | ⚠️ `needs_termination()` 有，但调用方未实现「终止进程树」（我方无 Job Object） |
| **★★ Job Object 未实现** | ⚠️ codex `:884` 用它终止**进程树**；我方只有 `TerminateProcess`（单个进程） |

### 7.1 ★★★★ 如实标注：「终止进程**树**」我方做不到

**〔codex `:884`〕**
```rust
if let Err(job_err) = job.terminate() { ... }
```
`job` 是 **Job Object** → 能终止**整棵进程树**。

**〔我方现状〕**
只有 `spawner.terminate(pid)` → `TerminateProcess(h, 1)` → **只杀根进程**。
若 helper 自己起了子进程 → **子进程会存活** → **孤儿进程**。

**〔★★★★ 这是一个真实的差异 → 如实标注，不假装对等。〕**

---

## 八、下一步

**最高价值的两项：**

| 优先级 | 项 | 价值 |
|---|---|---|
| **高** | **Job Object（终止进程树）** | 补齐真实差异 |
| 中 | 把取消接入 `recv` / `handshake` | 完整覆盖 |

**→ 下一步：Job Object（`lib.rs:884` 的 `job.terminate()`）。**
