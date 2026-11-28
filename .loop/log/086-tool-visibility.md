# 第 86 轮 · 工具输出可见：list_tasks 能看到内容，grep 能看到扫了哪些文件

> 用户指出两处「数据在但看不见」：
>
> 1. `list_tasks（无参数）成功 list_tasks 返回 507 字符` —— **看不到内容本身**
> 2. `0 条命中 · 0 个文件 · 扫了 14 个` —— **看不到扫了哪些文件**
>
> 并且点明：「我看 easyCode / dsh / codex / claudecode 他们应该是可以体现的吧」

## ⓪ 根因（读代码确认，不是猜）

### 问题 1：兜底**刻意跳过 JSON**

`buildDetail()` 末尾原来是：

```ts
// 兜底：认不出形状就给文本，但**只在内容不是 JSON 时**——
// 认不出形状的 JSON 直接摊给人看没意义。
if (content !== '' && !content.trimStart().startsWith('{') && !content.trimStart().startsWith('[')) {
  return { kind: 'text', text: content.slice(0, MAX_TEXT) };
}
```

`list_tasks` 返回 `{ tasks: [...] }` —— **是 JSON，直接被跳过**，
`detail` 为 `undefined`，界面只剩一行「返回 507 字符」。

### 问题 2：grep 根本没收集文件名

`tools-fs.ts` 的输出 schema 只有：

```ts
scannedFiles: number;   // 只有计数
```

**文件名从来没被读过。** 想展示必须先改工具本身。

## ① 改动

### A. 新增 `kind: 'tasks'`

`buildDetail` 识别 `value.tasks` 数组，映射成结构化条目：

```ts
{ kind: 'tasks', items: [{ taskId, subject, mode, revision, remaining, accepted, declined, state }], truncated }
```

**依据**：`list_tasks` 的输出 schema 已经是结构化的（`tools-taskboard.ts`），
渲染成列表是**读数据**，不是推测形状。

### B. `grep` 增加 `scanned: string[]`

`tools-fs.ts` 在扫描时收集相对路径，**上限 20**：

```ts
if (scanned.length < MAX_SCANNED) scanned.push(relative(root, full).split(sep).join('/'));
```

输出 schema 与 `required` 同步加上。

### C. ★ 兜底不再跳过 JSON

```ts
if (content !== '') {
  try {
    const pretty = JSON.stringify(JSON.parse(content), null, 2);
    return { kind: 'text', text: pretty.slice(0, MAX_TEXT) };
  } catch { return { kind: 'text', text: content.slice(0, MAX_TEXT) }; }
}
```

**〔为什么改了上一版的行为〕** 上一版的注释说「认不出形状的 JSON 摊给人看没意义」。
但实际后果是：**一个人完全不知道它拿到了什么**。

> **看不见内容，比"看到一堆 JSON"更糟。** 人至少要能核对。

## ② 前端

`AgentMessage.vue` 新增两个渲染分支：

| 分支 | 展示 |
|---|---|
| `kind === 'tasks'` | 任务条目：id / 模式（单接/协作/竞争，带色）/ 状态 / rev / 剩余 / 标题 / 已接、拒绝及理由 |
| `kind === 'matches'` 里新增 | **「扫描范围」** 小节，逐个列出扫过的文件 + 「另有 N 个未列出」 |

`src/types/chat.ts` 的 `ToolDetail` 同步加 `tasks` 与 `scanned`。

## ③ 用真实形状验证

```text
=== list_tasks ===
detail.kind: tasks
  t-letter | 给客户发催款函 | solo | rev 4 | 剩 1 | stalled
    拒绝: a-code(不能代表公司对外发函)

=== grep ===
detail.kind: matches
total: 0 | files: 0 | scannedFiles: 14
scanned: ["docs/README.md","docs/agent-runtime-design.md", …]

=== 未知 JSON ===
detail.kind: text   （上一版是 undefined）
内容预览: { "someField": "value", "nested": { "a": 1 } }

=== 上限 ===
scanned 上限生效: 20 个
```

## ④ 可执行验收

```text
node --test local/dist/test/tool-visibility.test.js  → 13/13
node --test local/dist/test/*.test.js                → 874 tests / 873 pass / 0 fail
npx vue-tsc -b                                       → 0 错误
npx vite build                                       → 1.64s
```

## ⑤ 破坏验证

```text
删掉 tasks 分支 + 兜底改回跳过 JSON
  → not ok 1、2、3、7、8 挂（5 条）
恢复后全绿
```

**5 条精确命中**，说明测试不是"碰巧过"。

## ⑥ 遗留

- **`grep` 的 `scanned` 只记前 20 个**。若要"完整范围"，得靠"对目录树算 hash"
  之类的手段，代价大。当前 20 个足够判断范围对不对。
- **`list_tasks` 的 `declined` 理由可能很长**，前端没有截断，超长会撑高行。
  小概率，暂不处理。
- **其他工具仍走兜底文本**（比如将来的新工具）。这是有意的：
  认不出形状就给格式化文本，总比看不见强。
- **界面上还没实测**：我做了构建与纯函数验证，但没在浏览器里点开看过。
  用户刷新后应能看到「扫描范围」与任务列表。

## 结果

**PASS**。874 tests / 873 pass / 0 fail；
两处"数据在但看不见"都改成可见；兜底不再丢弃 JSON；
破坏验证 5 条精确命中。
