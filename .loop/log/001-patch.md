# 第 1 轮：patch.ts

| 项 | 值 |
|---|---|
| 任务 | `patch.ts` 解析 + 定位 |
| 策略 | `PRE_ACCEPT` |
| 结果 | **PASS** |
| 测试 | 60 → 72（+12） |

---

## 做了什么

新建 `local/src/patch.ts`（约 210 行），导出：

```ts
parsePatch(text): ParsedPatch
locateHunk(content, hunk): number | null
PatchLine / PatchHunk / PatchFile / ParsedPatch
```

`local/src/index.ts` 加一行 re-export。

---

## ★ 为什么策略是 PRE_ACCEPT

开工前先读验收脚本，发现**它还在用旧的三数组结构**：

```js
eq(h.context, ['const a = 1;'], 'context');
eq(h.removed, ['const b = 2;'], 'removed');
eq(h.added, ['const b = 3;'], 'added');
```

但设计已经改成**保序单数组**（范式 §2.2，因为三数组丢行交错顺序）。

**这是"验收口径与设计不一致"** —— 按协议 §4.1，属于 `FAIL_VERIFY` 的前兆：
如果照旧验收写实现，实现会满足一个错误的规格。

**所以先改验收，再写实现。** 验收的 case 1 改成检查 `lines` 保序。

---

## 实现要点

### ① 保序是硬要求，不是风格

```ts
interface PatchLine { op: ' ' | '-'; text: string }   // '+' 也在，简写省略
interface PatchHunk {
  anchor: string | null;
  lines: PatchLine[];      // ← 保序
  startLine: number;       // 补丁文本里的 1-based 行号
}
```

**定位序列 = `lines` 里 `op !== '+'` 的行，按原顺序。**

这样"删除行夹在上下文行中间"能匹配。三数组结构做不到——它只有"先所有 context 再所有 removed"。

**我专门写了一条测试盯这个：**

```ts
' ctxA', '-del1', ' ctxB', '-del2', ' ctxC', '+new'
→ 期望 op 序列 [' ', '-', ' ', '-', ' ', '+']
```

### ② 空白容错

补丁的上下文行是 `' const a = 1;'`，剥掉前缀得到 `'const a = 1;'`（无缩进）。
文件里是 `'  const a = 1;'`（有缩进）。

**严格比较必然失配。** 所以比较时 `trim()` 两端。

这一条是实验里评审 agent 指出的——它实测过：严格比较返回 null，trim 返回正确行号。
如果没修，用例 5/7 会假失败，而**跟实现水平无关**。

### ③ 锚点可能多处出现

```ts
for (每个包含 anchor 的行) {
  if (从这行开始能匹配上 → 返回)
}
return null
```

**逐个尝试而不是只试第一个** —— 因为原文可能漂移，第一个 anchor 出现处接不上，后面某处能接上。

### ④ 畸形输入要抛带关键字的错

5 类：`Begin Patch` / `End Patch` / `Update File` / `empty hunk` / `unexpected line`。

`empty hunk` 的判定：hunk 里没有任何 `+` 或 `-`，只有上下文行 → 畸形。
**这个检查必须在挂上 hunk 时做**，因为解析过程中不知道后面还有没有改动行。

---

## 验证

```text
编译              exit 0
experiment/accept/b1.cjs .   → 8/8 通过，exit 0
patch.test.ts      12 个测试，12 pass
全量              72 tests / 71 pass / 0 fail / 1 skipped
```

**〔重复跑〕** 本任务全是确定性行为（字符串解析），按协议 §5 跑 1 次即可。
验收脚本本身也验过：干净仓库上会失败（exit 1），有实现后通过（exit 0）。

---

## 遗留与发现

| 项 | 说明 |
|---|---|
| **验收脚本与设计曾不一致** | 已修。**这暴露一个流程问题：设计改了之后，验收脚本要同步改** |
| `apply_patch` 的"应用"层还没做 | 本轮只做解析 + 定位。应用需要文件系统与沙箱上下文，留给工具层 |
| `parsedPatch` 不支持"新增文件"形式 | 当前只有 `*** Update File:`。`add file` 形式后续补（届时验收也要加） |

---

## 下一轮

**R0 任务板 + boardRevision CAS + 租约。**

依赖 `patch.ts`（任务板写快照要用原子写；虽然 `fsx.writeFileAtomic` 已够，但 `patch.ts` 是写入口的基础）。

**要特别小心的三个坑（协议 §11）：**

1. **必须两级 revision**：`boardRevision` + 每任务 `revision`，只比任务级会互相覆盖
2. **并发测试必须重复跑**：本次要写 20 路并发认领，重复跑 ≥20 次
3. **`mode` / `capacity` / `participants` / `declines` 都要有**，不能只做 solo
