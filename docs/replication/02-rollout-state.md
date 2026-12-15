# 02 · K7 留痕与状态：时间可插拔 + 单调时钟（第 3 轮）

**日期**：2026-12-15
**阶段**：阶段一 · 设计 loop · 第 3 轮
**子系统**：K7 留痕与状态（2,558 行 / 15 文件 / 8 模块）
**性质**：逐函数对齐 + 采纳点定义（不含实现）

---

## 一、本轮命中的最重要发现

> **`TimeProvider` 是一个 trait，`observation_clock` 是一个单调时间分配器。
> 时间在这套体系里是可插拔的，且**永不倒退**——这是「一切留痕」的硬前提。**

我方现状：**157 处时间调用散在 37 个文件**，无任何抽象层。

---

## 二、K7 八模块的真实形态（实测）

| 模块 | 形态 | 行数 | 职责 |
|---|---|---|---|
| `rollout` | 单文件 | **52** | 薄 facade，`pub use` 转发到 `codex_rollout` crate |
| `rollout_budget` | 单文件 | 214 | rollout 预算 |
| `thread_rollout_truncation` | 单文件 | 245 | 截断策略 |
| `session_rollout_init_error` | 单文件 | 66 | 初始化错误映射 |
| **`state`** | **目录（7 文件）** | **1,432** | 状态服务：`session` / `turn` / `auto_compact_window` / `turn_token_usage` |
| `thread_store_builder` | 单文件 | 105 | 存储构造 |
| **`observation_clock`** | 单文件 | **42** | ★ 单调时间分配器 |
| **`current_time`** | 单文件 | **49** | ★ `TimeProvider` trait |

**合计约 2,205 行**（不含 `*_tests.rs`）。

**〔注意 `rollout` 只有 52 行〕** 它全是 `pub use codex_rollout::*` —— 真正的实现在独立 crate `codex-rollout` 里。
**所以 K7 的实际规模要算上那个 crate，本轮的 2,558 行低估了。**

---

## 三、三方对照：时间抽象

| 项目 | `trait TimeProvider` | `CurrentTimeSource` | `ObservationClock` | 扫描 |
|---|---|---|---|---|
| **codex** | ✅ | ✅ | ✅ | 6,220 rs |
| **easyCode** | ✅ | ✅ | ❌ **无** | 5,352 rs |
| **dsh** | ❌ | ❌ | ❌ | 7,465 ts |
| **我方** | ❌ | ❌ | ❌ | 37 文件 / 157 处 |

### 3.1 ★ easyCode 删掉了 `ObservationClock`

这**再次证伪了「easyCode 是超集」**（LOOP.md 约束 A）。

`easyCode` 有 `TimeProvider` 但无 `ObservationClock`，说明它放弃了「时间单调性保证」。

**判定**：我方**采纳 codex 的 `ObservationClock`，不跟随 easyCode 的删减**。

理由：判据 6「一切留痕」要求日志顺序可靠。若时钟可回拨，日志会出现「后写的事件时间戳更早」，无法重放。

### 3.2 ★★ dsh 完全没有时间抽象

7,465 个 TS 文件，0 命中。

**这是一个真实差异，但要谨慎判断**：可能是 DSH 用别的方式（如注入 `Date` 或每次调用传 `now` 参数）。

**INCONCLUSIVE**：
- 为什么推不出：没有命中，但不等于没有等价机制（可能叫别的名字，或通过参数传递）
- 需要什么才能推出：读 DSH 的 `session`（293 文件）与 `context`（40 文件）看时间从哪来
- 本轮如何处理：**标 INCONCLUSIVE，第 11 轮（session）时核实**

---

## 四、逐函数对齐

### 4.1 `TimeProvider` trait —— 缺

参考：`codex:codex-rs/core/src/current_time.rs:18`

```rust
pub trait TimeProvider: Send + Sync {
    fn current_time(&self, thread_id: ThreadId) -> Result<DateTime<Utc>>;
    fn sleep(&self, thread_id: ThreadId, duration: Duration) -> SleepFuture<'_>;
}
```

**两个方法，不只是「读时间」，还有「等待」**。

- `current_time(thread_id)` —— 注意带 `thread_id`，说明**每个会话可以有独立的时间视图**
- `sleep(thread_id, duration)` —— 返回值可被 drop 取消

**判定：缺**。我方 `Date.now()` 直接调用，无 trait、无注入、无取消。

### 4.2 两个实现 + 配置切换 —— 缺

参考：`codex:codex-rs/core/src/current_time.rs:28`（`SystemTimeProvider`）
参考：`codex:codex-rs/core/src/current_time.rs:43`（`resolve_time_provider`）
参考：`codex:codex-rs/core/src/config/mod.rs:1451`（`clock_source` 配置项）

```rust
match config.map(|c| c.clock_source).unwrap_or_default() {
    CurrentTimeSource::System   => Ok(Arc::new(SystemTimeProvider)),
    CurrentTimeSource::External => external_provider.ok_or_else(|| anyhow!(
        "clock_source is external, but no external current-time provider is available")),
}
```

**★★★ fail-closed**：配置要求 external 但没提供 → **报错，不静默降级**。

这正好符合我方「不可插拔的契约」里的 fail-closed 原则。

**判定：缺**。

### 4.3 `ObservationClock` 单调分配器 —— 缺

参考：`codex:codex-rs/core/src/observation_clock.rs:20`

```rust
pub(crate) fn observe(&mut self, wall_clock_ms: i64) -> i64 {
    let time = self.last_assigned_ms.unwrap_or(wall_clock_ms).max(wall_clock_ms);
    self.last_assigned_ms = Some(time);
    time
}
```

**核心逻辑只有一行**：`max(上次分配, 墙上时钟)`。

**效果**：即使系统时钟回拨，分配出的时间戳仍单调递增。

**为什么必须有**：判据 6 要求日志可重放。时间戳倒退 → 排序错乱 → 重放结果不一致。

**判定：缺**。我方 `message.appendMessage` 用 `new Date().toISOString()`，无单调保证。

### 4.4 从历史恢复时钟水位 —— 缺

参考：`codex:codex-rs/core/src/observation_clock.rs:11`（`restore`）

```rust
fn restore(&mut self, items: &[RolloutItem]) {
    let floor = items.iter()
        .filter_map(|item| item.realtime_observed_at_ms()
            .or_else(|| match item {
                RolloutItem::Compacted(c) => c.resume_metadata.as_ref()
                    .and_then(|m| m.observation_clock_floor_ms),
                _ => None,
            }))
        .max();
    if let Some(floor) = floor { self.observe(floor); }
}
```

**这是最精妙的一处**：重启后从历史里找**最大时间戳**作为水位，避免「重启后时间倒退」。

**而且 `Compacted` 变体带 `observation_clock_floor_ms`** —— 说明压缩时要把时钟水位也存进去。

**判定：缺**。我方重启后从头算，没有水位概念。

### 4.5 `state` 目录（1,432 行 / 7 文件）—— 部分对应

| 文件 | 行数 | 职责 | 我方对应 |
|---|---|---|---|
| `session.rs` | 461 | 会话状态 | `conversation.ts` 357 行 |
| `turn.rs` | 297 | turn 状态 | `turn.ts` 632 行 |
| `turn_token_usage.rs` | 43 | token 用量 | `model.ts` 的 `ModelUsage` |
| `auto_compact_window.rs` | 216 | 自动压缩窗口 | `compaction.ts` 271 行 |
| `service.rs` | 142 | 状态服务 | 无 |
| `mod.rs` | 19 | 导出 | 无 |

**判定：部分对应**。我方有等价模块但未逐函数对齐（留给 K3/K4 轮）。

### 4.6 `rollout` 的薄 facade 模式 —— 值得学

参考：`codex:codex-rs/core/src/rollout.rs:2`

**52 行全是 `pub use`**。真正的实现在独立 crate `codex-rollout`。

**这个模式的价值**：core 不直接依赖实现，而是依赖一个 facade crate。**这本身就是可插拔的形态**——换实现只改 facade 的 `pub use` 目标。

**判定：值得采纳为「模块边界」范式**（我方 `index.ts` 的 44 个 `export *` 是反例：它暴露实现，不是 facade）。

---

## 五、采纳点（本轮定稿）

| # | 采纳什么 | 参考出处 | 为什么不采纳替代方案 |
|---|---|---|---|
| **A1** | `TimeProvider` trait（`current_time` + `sleep`，带 `thread_id`） | `codex:codex-rs/core/src/current_time.rs:18` | easyCode 也有同样的 trait，两方一致 |
| **A2** | `clock_source: System \| External` 配置 + **fail-closed** | `codex:codex-rs/core/src/config/mod.rs:1451` | 缺 provider 时报错而非降级，符合我方契约 |
| **A3** | `ObservationClock` 单调分配器（`max(上次, 墙上)`） | `codex:codex-rs/core/src/observation_clock.rs:20` | easyCode 删掉了它；我方**采纳 codex**，因为判据 6 需要可重放 |
| **A4** | 从历史恢复时钟水位（`restore`） | `codex:codex-rs/core/src/observation_clock.rs:11` | 无替代方案能解决「重启后倒退」 |
| **A5** | 压缩时把时钟水位存进 `resume_metadata` | `codex:codex-rs/core/src/observation_clock.rs:16` | 与判据「压缩不是删除」一致 |
| **A6** | facade 模块模式（薄 `pub use`，实现独立） | `codex:codex-rs/core/src/rollout.rs:2` | 我方 `index.ts:1` 是反例（44 个 `export *` 暴露实现） |

---

## 六、不采纳及理由

| 不采纳 | 理由 |
|---|---|
| easyCode 的「无 `ObservationClock`」 | 判据 6 要求日志可重放，时钟倒退会破坏重放 |
| codex 的 `ThreadId` 类型 | 我方用 `string` 作 `agentId`/`conversationId`；引入 branded type 是独立重构，留给 K3 |
| `chrono` 依赖 | 我方零运行时依赖（`model.ts:4` 的设计取舍）；用 `number`（epoch ms）代替 `DateTime<Utc>` |

---

## 七、我方现状量化（本轮实测）

```text
时间调用总数: 157 处
   Instant::now()      59
   Date.now()          51
   SystemTime::now()   22
   new Date()          17
   setTimeout(          6
   setInterval(         2

涉及文件: 37 个
最密集: sandbox/src/ipc_pipe.rs (34) / ipc_framed.rs (22) / local/src/worker.ts (11)
```

**结论：无任何时间抽象层。**

**但要注意**：`Instant::now()`（59 处，Rust 侧）**本来就是单调的**——它不受系统时钟影响。
所以真正需要改的是 `Date.now()`（51）与 `new Date()`（17），共 **68 处**。

**`Sandbox/ipc_pipe.rs` 的 34 处 `Instant::now()` 不需要改**——Rust 的 `Instant` 已经是单调时钟。

---

## 八、本轮 INCONCLUSIVE

| # | 项 | 为什么推不出 | 需要什么 | 本轮处理 |
|---|---|---|---|---|
| **I1** | dsh 是否有等价的时间机制 | 7,465 ts 文件 0 命中，但不等于没有（可能叫别的名或按参数传） | 读 `dsh:packages/session` 与 `dsh:packages/context` 看时间来源 | 标 INCONCLUSIVE，第 11 轮核实 |
| **I2** | K7 真实规模 | 本轮只算 core 内 8 模块（2,205 行），`rollout` 转发到 `codex-rollout` 独立 crate，该 crate 未计入 | 测 `codex-rollout` / `easycode-rollout` 的规模 | 下一轮补测 |
| **I3** | `thread_id` 出现在 `TimeProvider` 的方法签名里，含义是否「每会话独立时钟」 | 源码无注释说明；只在 `SystemTimeProvider` 里被忽略 | 读 `codex-rollout` 与 `session` 看是否真按 thread 分配 | 保留原签名，实现时忽略参数，标 INCONCLUSIVE |
| **I4** | 我方 68 处 `Date.now()`/`new Date()` 哪些该改 | 需逐个判断「是审计用还是逻辑用」 | 逐文件读 | 阶段二逐处处理 |

---

## 九、阶段二实现计划（本子系统）

| 步 | 做什么 | 破坏验证怎么做 |
|---|---|---|
| **1** | 加 `clock.ts`：`TimeProvider` 接口 + `SystemClock` 实现 | 破坏「clock_source=external 但无 provider」→ 必须报错（fail-closed） |
| **2** | 加 `observation-clock.ts`：单调分配器 | 破坏 `max()` 为 `min()` → 测试必须抓到时序倒退 |
| **3** | 加 `restore()`：从历史恢复水位 | 破坏「不恢复水位」→ 测试必须抓到重启后倒退 |
| **4** | 把 68 处 `Date.now()`/`new Date()` 逐步换成 `clock.now()` | 破坏「换成 `Date.now()` 直接用」→ 测试断言时钟不单调 |
| **5** | `message.appendMessage` / `agent-state.appendWakeTrace` 改用单调时钟 | 破坏「用墙上时钟」→ 造时钟回拨场景，测试抓到乱序 |
| **6** | facade 化 `index.ts` | 破坏「导出实现模块」→ 测试断言公开面只有 facade |

---

## 十、下一轮（第 4 轮）预告

按依赖倒序，第 4 轮做 **K5 权限与守卫**（12,865 行 / 34 文件）。

**但 K5 我方已有 24,748 行沙箱**。所以第 4 轮的性质不同：

```text
不是「复刻缺失的部分」，是「对照补齐」——
读 codex/easyCode 的 guardian/sandboxing，找出我方沙箱里
   ① 有但没有对应测试的
   ② 逻辑不同但不知道谁对
   ③ 完全没有的
```

**这需要先确认「我方 24,748 行是否真的覆盖了 K5 的 12,865 行」**——不能只比行数。

---

## 十一、本轮核验

本文档必须通过 `node .loop/fusion/verify-replication.cjs 02`，全部 `file:line` 真实存在。

**〔★★★★★ 本轮自纠〕** 我第一版写的 `current_time.rs:16` / `:33` / `:46` 全部偏移，
核验器报「行号指向空行」。真实行号用脚本查得：

- `pub trait TimeProvider` → **:18**
- `struct SystemTimeProvider` → **:28**
- `fn resolve_time_provider` → **:43**

**教训：行号必须用脚本查（`grep -n` 或 node 逐行匹配），不能靠目测或记忆。**
这正是 LOOP.md 第 ④ 步「交叉核验」存在的理由。
