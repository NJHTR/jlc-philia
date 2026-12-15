# 阶段二第 4 步：A1–A6 时间可插拔 + 单调时钟

**日期**：2026-12-16
**轮次**：16（阶段二第 4 步）
**采纳点**：A1–A6（TimeProvider / fail closed / ObservationClock / restore / 水位 / facade）
**依据**：`docs/replication/02-rollout-state.md`

---

## 一、做了什么

### 1. `local/src/clock.ts`（新建 ~200 行）

| 采纳点 | 实现 | codex 依据 |
|---|---|---|
| **A1** | `TimeProvider` 接口 | `current_time.rs:18` |
| **A2** | `resolveClock` + **fail closed** | `current_time.rs:43` |
| **A3** | `ObservationClock`（`max(上次, 墙上)`） | `observation_clock.rs:20` |
| **A4** | `restore(historicalMs)` | `observation_clock.rs:11` |

**三个实现类**：`SystemClock` / `FixedClock` / `ObservationClock`。

### 2. 接线：`message.ts` 的 `appendMessage`

消息的 `ts` 是**留痕的时间基准**，改为走单调分配器：

```typescript
options: { clock?, observationClock? } = {}
// ts: draft.ts ?? formatTs(options)
```

**优先级**：`draft.ts`（显式回溯导入）> 单调分配器 > 墙上时钟（向后兼容）。

---

## 二、★ 我方与 codex 的三处不同（都有理由）

### 1. 不给 `TimeProvider` 加 `sleep` 方法

codex 的 trait 有 `sleep`，因为要支持「可取消的等待」。**我方用 `AbortSignal` + `setTimeout` 已覆盖**，再包一层只多一跳。

### 2. 多一个 `ClockSource = 'fixed'`

codex 只有 `System | External`。我方加 `fixed` —— **测试需要固定时钟，把「测试模式」显式化**，避免测试代码各处手写假时钟。

### 3. `now` 签名保留 `agentId` 但实现忽略

照 codex 的 `thread_id`（每线程可有独立时间视图）。当前无重放场景，**INCONCLUSIVE（I37）**：保留签名，实现忽略。

---

## 三、★ I4 已答复：70 处时间调用逐处分类

实测 **70 处** `Date.now()`/`new Date()`。按用途分四类：

| 类 | 特征 | 该改吗 | 例子 |
|---|---|---|---|
| **audit** | 写进记录的时间戳 | ✅ **必须改**（要单调） | `ts:` / `at:` / `createdAt:` |
| **logic** | 超时/预算判断 | ✅ 该改（可测） | `deadline` / `durationMs` |
| **identity** | 唯一串 | ❌ 不改（只需唯一） | `process.pid-${Date.now()}` |
| **elapsed** | 已有注入点 | ⚠️ 保留默认值 | `options.now ?? Date.now()` |

**一个好消息**：**多数模块已经支持注入 `now` 参数**（`memory-ledger` / `taskboard` / `conversation` 都有 `options.now ?? Date.now()`）。这批次不用改。

**本轮只改了最关键的 audit 路径**：`message.appendMessage` 的 `ts`。

**剩余待改**（记录，不假装做了）：
- `worker.ts` 的 10 处（其中的 `now:` 多是传给已有注入点的，风险低）
- `tools.ts` 的 `ts:`（审批/违规落盘）
- `memory-sleep.ts` 的 `at:` / `finishedAt:`
- `agent-chat.ts` 的 `ts:`

**为什么不一口气全改**：改错 audit 路径会让既有日志格式变化，需要逐处确认语义。
先改最核心的一条（消息 ts），其余按需。

---

## 四、实测数据

| 指标 | 值 |
|---|---|
| 新增测试 | **28 个** |
| 测试总数 | 1945 → **1972** |
| 通过 | **1971** |
| 失败 | **0** |
| 破坏验证 | **11 条全部抓到，0 漏，0 编译错** |
| 无害改动 | 2 条，**0 误报** |
| 产物检查 | **25 项全过** |

---

## 五、★ 破坏验证抓到一个测试缺陷（很典型）

破坏 #11「`formatTs` 不用单调分配器」**没被抓到**。

**原因**：原测试只断言「ts 单调」。但退回 `new Date()` 用**系统真实时间**也单调 —— 系统时间在测试跑的这一瞬间永远递增。**所以测试逻辑上无法区分两条路。**

**这是测试缺陷，不是实现缺陷。**

**修正**：加测试「★ ts 精确来自给定时钟」——

```typescript
{ clock: new FixedClock(1000), observationClock: new ObservationClock() }
→ 断言 messages[0].ts === new Date(1000).toISOString()
→ 即 '1970-01-01T00:00:01.000Z'
```

**若 formatTs 退回 `new Date()`，ts 会是「现在」—— 立刻不匹配。**

**这是本轮最有价值的教训**：
> 「断言单调」抓不到「没用分配器」，
> 因为**墙钟本身也是单调的**。
> 必须断言**精确值**才能区分。

---

## 六、留下什么

| 文件 | 变化 |
|---|---|
| `local/src/clock.ts` | **新建**（约 200 行） |
| `local/src/message.ts` | `appendMessage` 加 `clock`/`observationClock` 选项、`formatTs` |
| `local/test/clock.test.ts` | **新建**（28 个测试） |
| `.loop/fusion/break-clock.cjs` | **新建**（11 条破坏 + 2 条无害） |
| `.loop/fusion/verify-clock-artifacts.cjs` | **新建**（25 项检查） |

---

## 七、INCONCLUSIVE

| # | 项 | 为什么推不出 | 需要什么 | 本轮处理 |
|---|---|---|---|---|
| **I37** | `now(agentId)` 是否需要独立的每 agent 时间视图 | 没有重放场景，无法验证 | 做重放功能时才能定 | 保留签名，实现忽略 |
| **I38** | 剩余 60 余处时间调用哪些必须改 | 需逐处判断 audit/logic/identity | 逐个文件读 | 本轮只改消息 ts，其余按需 |

---

## 八、验证命令

```powershell
npm run local:test                                  # 1971 pass / 0 fail
node .loop/fusion/break-clock.cjs                   # BREAK-TEST OK（11/11）
node .loop/fusion/verify-clock-artifacts.cjs        # ARTIFACT-CHECK OK（25/25）
```
