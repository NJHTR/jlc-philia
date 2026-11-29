# 第 99 轮 · A：写能力（apply_patch）—— 并发现两个互相掩护的 bug

> 用户：「先做 A（写能力）然后做 B」
> 本轮落地 A。过程中发现了**两个互相掩护的 bug**，这是本轮最有价值的部分。

## ① 产出

| 文件 | 作用 | 行数 |
|---|---|---|
| `local/src/tools-write.ts` | **唯一的写工具** `apply_patch` | 260 |
| `local/test/tools-write.test.ts` | 23 条测试 | 320 |
| `local/test/patch-regression.test.ts` | **7 条回归测试** | 170 |
| `local/src/patch.ts` | 加 `Add File` 支持 + 修 flush bug | 改动 |
| `local/src/tools-fs.ts` | 导出 `resolveInWorkspace` | 改动 |

## ② 依据文档（先读再写）

`docs/agent-page-paradigm.md §2.2「写路径只有一条：补丁」`：

> **Agent 改文件不该用 `write_file(path, content)`。唯一的写入工具是 `apply_patch(path, hunks)`。**
>
> 〔为什么这不是偏好〕因为审计、回滚、并发控制**都依赖 diff**。
> 一旦允许"整文件覆盖"，这三件事同时失效，事后无法补救。

`docs/agent-collaboration-design.md §7.2`：

```text
write_scope: none / workspace / fs     ← 最高是 workspace，没有 fs
approval:    auto / ask / never        ← 写操作默认 ask
```

## ③ 工具声明

```ts
name: 'apply_patch'
permission: { workspace: 'write', requireApproval: true }
sideEffect: 'reversible'     // 补丁可反向应用
idempotent: false            // 同一补丁二次应用会定位失败
kind: 'edit'
```

## ④ ★★ 两个互相掩护的 bug（本轮最重要的发现）

### bug ①：`parsePatch` 遇到新文件段时不 flush 上一个 hunk

```ts
// 错误：
if (line.startsWith(UPDATE)) {
  current = { path, hunks: [] };   // ← 上一个 hunk 直接丢了
  hunk = null;
}
```

**后果**：多文件补丁里，**除最后一个文件外，前面的 hunks 全丢**。

而 `applyHunks(content, [])` **合法地**返回「原内容不变」——
于是**"改动看着成功、文件其实没变"**。静默失效，不报错。

### bug ②：`apply_patch` 边算边写 → 半应用

原来循环里每个文件「算完就写」：`a.txt` 写下去了，`b.txt` 失败 → **半应用**。

### ★ 它们如何互相掩护

> **bug ① 掩盖了 bug ②。**
>
> 因为前面文件的 hunks 是空的 → `applyHunks` 返回原内容 → 写回去等于没改
> → 所以"看起来原子"。

**我是查「多文件补丁为什么没有半应用」时发现 ① 的。**
当时我以为原子性成立，实际是**第一个文件压根没被改**。

### 破坏验证完整证明了这个掩护关系

```text
只破坏 ①（解析器不 flush）    → 3 条挂（含"正常两文件都要改"）
只破坏 ②（改回边算边写）      → 2 条挂（正是原子性两条）
两个都破坏                    → 只挂 3 条（① 又掩盖了 ②）
```

**这个不对称正是掩护关系的证据。**

## ⑤ 修法

### 修 ①：每个文件段开始时 flush

```ts
if (line.startsWith(UPDATE)) {
  if (current !== null) flush(hunk, current, lineNo);   // ← 加这一行
  current = { path, kind: 'update', hunks: [] };
```

`Add File` 分支同样处理。

### 修 ②：改成两阶段

```text
③ 计算阶段：算出每个文件的新内容，**不写盘**
④ 写盘阶段：此时不会再失败（除 IO 异常）
```

**写盘本身不是原子的**（第 2 个文件 IO 失败时第 1 个已写），
但那属于"磁盘坏了"级别的异常，与"补丁内容有问题"是两类事，
不值得为此引入两阶段提交。**这个边界写进了注释。**

## ⑥ 也加了 `Add File` 支持

范式说「新建文件也用 apply_patch 的 "add file" 形式」。
第 98 轮之前解析器**只支持 `*** Update File:`**，根本没法新建文件。

### ★ 一个格式判断错误（我差点把对的改错）

第一版我写了测试断言「Add 段里带 `+` 前缀 → invalid」。

**那是错的** —— codex / easyCode 的 `apply_patch` 里，Add File 段的每一行
**本来就带 `+` 前缀**：

```text
*** Add File: docs/x.md
+# 标题
+正文
```

正确行为是**去掉前缀**，不是拒绝。已改实现与测试。

> **如果按第一版的断言去"修"，会把正确的格式判成错误。**

## ⑦ 可执行验收

```text
node --test local/dist/test/tools-write.test.js      → 23/23
node --test local/dist/test/patch-regression.test.js → 7/7
node --test local/dist/test/*.test.js                → 1155 tests / 1154 pass / 0 fail
npx vue-tsc -b                                       → 0 错误
```

**实测四种场景**（真实文件系统）：

```text
✓ 正常多文件        a=改了 A  b=改了 B  +2 -2
✓ 后一个不存在      not_found  两者原样
✓ 后一个上下文对不上  invalid    两者原样
✓ 后一个路径越界    forbidden  原样
```

## ⑧ 遗留

- **审批还没接**：工具声明 `requireApproval: true`，但 `preExecute` 闸门
  在 `worker.ts` 里没有为写工具配 `ask` 分支。现在如果 agent 调它，
  会走 fail-closed → `forbidden`（不会误放行，但也用不了）。
  **这是下一步要接的**。
- **没有挂进工具注册表**：`workspaceWriteTools()` 已导出，但没有地方调用它。
  agent 现在还看不到 `apply_patch`。
- **`write_scope` 预设未落地**：`READ_ONLY / WRITE_ASK / WRITE_AUTO` 三个预设
  还没在配置里表达。
- **删除文件未支持**：`*** Delete File:` 没做（文档提到但本轮没实现）。
- **没有反向补丁**：`sideEffect: 'reversible'` 声明了，但没有生成反补丁的机制。

## 结果

**PASS（引擎层）**。1155 tests / 1154 pass / 0 fail；
**发现并修复两个互相掩护的 bug**，破坏验证完整证明了掩护关系；
写入能力的引擎就绪，但**尚未挂进注册表与审批链**。
