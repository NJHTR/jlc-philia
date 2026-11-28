# 计划：工具输出的可见性（第 86 轮）

> 用户指出的两个具体问题：
> 1. `list_tasks（无参数）成功 list_tasks 返回 507 字符` —— **看不到内容本身**
> 2. `0 条命中 · 0 个文件 · 扫了 14 个` —— **看不到扫了哪些文件**

---

## 0. 现状诊断（已读代码确认）

### 问题 1：JSON 结果的兜底被跳过

`agent-activity.ts` 的 `buildDetail()` 末尾：

```ts
// 兜底：认不出形状就给文本，但**只在内容不是 JSON 时**
if (content !== '' && !content.trimStart().startsWith('{') && !content.trimStart().startsWith('[')) {
  return { kind: 'text', text: content.slice(0, MAX_TEXT) };
}
```

`list_tasks` 返回 `{ tasks: [...] }` —— **是 JSON，直接被跳过**，`detail` 为 `undefined`，
前端只剩 `digest` 那一行 "返回 507 字符"。

**`ToolDetail` 现有四种 kind：`matches` / `lines` / `entries` / `text`。**
没有一种能表示"任务列表"，所以即使不跳过也没有正确的渲染形状。

### 问题 2：grep 不记录扫描文件名

`tools-fs.ts:153` 的输出 schema：

```ts
scannedFiles: number;   // 只有计数
```

**文件名根本没被收集。** 想展示必须先改工具输出。

---

## 1. 要做的三件事

### A. `list_tasks` → 新增 `kind: 'tasks'`

`buildDetail` 增加分支：识别 `value.tasks` 数组，映射成：

```ts
{
  kind: 'tasks',
  items: [{ taskId, subject, mode, revision, remaining, accepted, declinedCount, state }],
  truncated: boolean
}
```

**依据**：`list_tasks` 的输出 schema 已经是结构化的（`tools-taskboard.ts:37-48`），
渲染成表格是**读数据**，不是猜。

### B. `grep` → 补 `scanned: string[]`

`tools-fs.ts` 收集扫描过的文件名（**上限，别把 500 个文件名塞进 trace**），
`buildDetail` 把它带进 `kind: 'matches'`。

**要定上限**：`MAX_SCANNED_NAMES = 20`——超出就只给计数 + 提示"还有 N 个"。

### C. 兜底不再跳过 JSON

现在"JSON 就不展示"是个**刻意的选择**（注释说"摊给人看没意义"），
但结果是**完全看不到内容**。改成：

```ts
// 认不出形状的 JSON：格式化后展示（有上限），而不是丢弃
if (jsonLike) return { kind: 'text', text: prettyPrint(value).slice(0, MAX_TEXT) };
```

**理由**：看不见内容比"看到一堆 JSON"更糟。
JSON 至少能让人核对"它到底拿到了什么"。

---

## 2. 前端要跟着改

`ToolDetail` 是判别联合，`AgentMessage.vue` 里已有 `v-if kind === 'matches'` 等分支。
新增 `tasks` 分支 + `matches` 里渲染 `scanned` 列表。

**注意**：`src/types/chat.ts` 里的 `ToolDetail` 类型要同步。

---

## 3. 验收

| # | 标准 |
|---|---|
| 1 | `list_tasks` 的结果在展开后能看到任务列表（id / 标题 / 模式 / 剩余） |
| 2 | `grep` 的展开能看到"扫了哪些文件"（有上限） |
| 3 | 认不出形状的 JSON 也要能展开看内容 |
| 4 | 截断有上限，不把整份文件塞进 trace |
| 5 | 现有 861 条测试不退化 |

**破坏验证**：把 `buildDetail` 的 `tasks` 分支删掉 → 测试要挂。

---

## 4. 明确不做

- **不展示完整 output 原文**（可能几十 KB）：只展示结构化摘要 + 上限。
- **不改工具的返回 schema 形状**（`scannedFiles` 保留，只增加 `scanned`）。
- **不做虚拟滚动**：任务列表通常 < 20 条。
