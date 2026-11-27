# 第 10 轮：每个 agent 一份私有状态

| 项 | 值 |
|---|---|
| 任务 | 按"每个 agent 独立"补齐私有状态 |
| 策略 | `FIRST`（用户指出问题后，先查参考项目与自己文档） |
| 结果 | **PASS** |
| 测试 | 223 → 236（+13） |

---

## ★ 用户指出的问题

> "每一个 agent 都是独立的，意味着有一些东西也得是单独一份"

**查了参考项目 + 我自己的文档，发现三处矛盾：**

| 项 | codex | easyCode | 我的设计文档 | 我的实现 |
|---|---|---|---|---|
| 模型/provider | `model_provider` **per-thread** | — | — | ❌ **全局一份** |
| 工作目录 | `cwd` **per-thread** | `worktree` 每会话一份 | `agents/<id>/workspace` | ❌ **没用上** |
| 记忆模式 | `memory_mode` **per-thread** | — | `agents/<id>/memory` | ❌ **完全没做** |
| persona | — | `agent-roles` | 有 | ❌ **硬编码在代码里** |
| 唤醒痕迹 | — | — | `agents/<id>/` | ❌ **纯内存，重启就丢** |

**最严重的是：`agents/<agentId>/` 这个目录，我的设计文档写了，实现里根本没建。**

意味着 **agent 重启后什么都不记得**——连续性这条"个体性"根本没落地。

---

## 证据：codex 的 thread 元数据

```rust
pub struct ThreadPersistenceMetadata {
    /// Effective working directory for environment-backed threads.
    pub cwd: Option<PathBuf>,
    /// Model provider associated with the thread.
    pub model_provider: String,
    /// Memory mode associated with the live thread.
    pub memory_mode: MemoryMode,
}
```

**cwd、model_provider、memory_mode 全部挂在 thread 上，不是全局配置。**

---

## 做了什么

新建 `local/src/agent-state.ts`（约 220 行）+ 13 个测试。

```text
~/.jlc/agents/<agentId>/
├─ config.json      模型、窗口、persona、工具、工作区授权
├─ wakes.ndjson     唤醒痕迹（含沉默），append-only
├─ workspace/       工位：草稿、TODO、笔记
└─ memory/          记忆（留给记忆那轮）
```

CLI 新增：

```bash
jlc agent init <agentId> [--model <m>] [--window <n>] [--name <名>]
jlc agent show <agentId>
```

---

## 实测：两个 agent 配置互不影响

```text
a-contract:
  model       = deepseek-flash
  window      = 32000
  persona.name= 合同助手
a-code:
  model       = deepseek-v4-pro
  window      = 128000
  persona.name= 代码助手
```

**同一台机器、同一个 `~/.jlc`，两个 agent 各有自己的模型和人格。**

---

## 三个设计点

### ① 读配置无副作用

```ts
export async function loadAgentConfig(root, agentId): Promise<AgentConfig> {
  const text = await readTextFile(p.config);
  if (text === null) return { agentId, ...structuredClone(DEFAULT_AGENT_CONFIG) };
  ...
}
```

**不存在就返回默认值，不自动写盘。** 创建要用 `ensureAgentConfig`，那是显式的。

**为什么**：读不该产生副作用。否则"看一眼配置"就建了目录，很难排查"这个目录怎么来的"。

### ② 配置浅合并，向前兼容

```ts
return {
  agentId,
  model: { ...DEFAULT_AGENT_CONFIG.model, ...parsed.model },
  windowTokens: parsed.windowTokens ?? DEFAULT_AGENT_CONFIG.windowTokens,
  ...
};
```

**老配置缺字段不会崩。** 加新字段时不用写迁移脚本。

### ③ 痕迹落盘，但失败不影响工作

```ts
await appendWakeTrace(...).catch(() => {
  // 痕迹写失败不该影响 agent 工作——它不是真相源
});
```

**为什么**：痕迹是诊断用的，不是真相。写失败降级，不阻塞。

**〔为什么要落盘〕** 内存日志重启就丢。而"它为什么没回我"这个问题，往往是在重启之后才被问的。

---

## 破坏验证

| 破坏 | 结果 |
|---|---|
| **所有 agent 共用同一目录** | ✅ **4 条**挂：目录不同、模型不同、persona 不同、痕迹隔离 |

---

## 验证汇总

```text
编译                exit 0
agent-state 验收    13/13，exit 0
时序测试            worker + serve-worker 各 20 次，0 失败
全量                236 tests / 235 pass / 0 fail / 1 skipped
实测                两个 agent 各有 config.json，模型/窗口/人格各不相同
```

---

## 遗留：还有哪些该 per-agent 但没做

| 项 | 现状 | 说明 |
|---|---|---|
| **记忆** | 只建了空 `memory/` 目录 | M0–M6 那轮做 |
| **工具授权** | `config.tools` 字段有，没人用 | 工具层还没做 |
| **工作区授权** | `config.workspaces` 字段有，没人用 | 权限那轮做 |
| **模型 key** | 仍然全局一份（`~/.jlc/secrets.json`） | 合理：key 属于人，不属于 agent |
| **速率/成本配额** | 无 | 每个 agent 该有独立的预算 |
| **并发上限** | 无 | 多个 worker 同时醒来会同时调模型 |

**〔还有一个该共享但可能被误当私有的〕**

| 项 | 该共享还是私有 | 为什么 |
|---|---|---|
| 会话消息流 | **共享** | 所有人读同一条流，各自的 watermark 不同 |
| 任务板 | **共享** | 必须共享才能 CAS 竞争 |
| 唤醒队列 | **私有** | 每个 agent 自己的待唤醒 |
| 唤醒痕迹 | **私有** | 它自己的行为记录 |

---

## 下一个任务

**R4 压缩**：`shadowedSeqs` + 回读。

但也可以先做**工具层**——因为现在 agent 还是"只能聊天"（它自己说了"我没有读文件的能力"）。

**两条路都合理：**

| 选项 | 理由 |
|---|---|
| **R4 压缩** | 多轮对话很快撑爆窗口，没有压缩"多轮"跑不起来 |
| **工具层** | 能读文件的 agent 才叫干活；压缩是"太长"的问题，现在是"没用"的问题 |

**我倾向工具层**——因为"能读文件"带来的价值跃升，比"能聊更久"大。
