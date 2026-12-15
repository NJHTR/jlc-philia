# 阶段二第 6 步：A13 / A14 上下文片段类型化 + 指令分层

**日期**：2026-12-16
**轮次**：18（阶段二第 6 步）
**采纳点**：A13（片段类型 + 统一接口）+ A14（指令三层）
**依据**：`docs/replication/05-k4-context.md`

---

## 一、★ 核心改动：消除枚举耦合

### 改动前（耦合）

```typescript
// assemble.ts 原排序
return KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind);
```

**后果**：加一种新片段必须改 `KIND_ORDER` 常量，于是**装配器必须认识所有片段类型** ——
「加一个上下文来源」变成「改核心模块」。

### 改动后（自描述）

```typescript
const ao = a.order ?? KIND_ORDER.indexOf(a.kind);
const bo = b.order ?? KIND_ORDER.indexOf(b.kind);
return ao - bo;
```

**片段自带 `order`，装配器只做数值比较，不认识任何具体片段。**

**验收标准**：加一个新片段，**不改 `KIND_ORDER`，不改 `assemble`**。
这一点有测试钉住（`★★★ 加一个新片段不需要改 KIND_ORDER`）。

---

## 二、`local/src/fragment.ts`（新建 ~260 行）

| 导出 | 作用 |
|---|---|
| `ContextFragment` | 片段契约（`id` / `order` / `retention` / `render()` / 可选 `seq`,`age`） |
| `ORDER` | 内置槽位（间距 **100**，留插入空间） |
| `toSegment` | 片段 → assemble 的 Segment |
| `textFragment` / `optional` / `required` | 便捷构造 |
| **`instructionOrder`** | 指令三层顺序（**唯一真相源，函数而非常量表**） |
| `instructionFragment` / `instructionFragments` | 指令片段构造 |

### 为什么 `order` 用数字而不枚举下标

**枚举下标要求装配器认识枚举 —— 那就是耦合。数字让片段自己声明位置。**

### 为什么槽位间距是 100

**新片段可以插到 150 而不动别人。连续整数会让「插入」变成「重排全部」。**

---

## 三、A14 指令分层

```typescript
instructionOrder('base')      // = identity - 50
instructionOrder('developer') // = identity - 25
instructionOrder('user')      // = identity + 25
```

**三层都排在 `identity` 附近** —— 它们与身份同属「最不该被稀释」的内容。

**三层都是 `Required`** —— 缺了模型就不知道规矩。

**为什么不合并成一个片段**：合并会丢掉「哪条来自哪一层」的信息，冲突时无法判断谁该覆盖谁。

---

## 四、实测数据

| 指标 | 值 |
|---|---|
| 新增测试 | **24 个** |
| 测试总数 | 1998 → **2022** |
| 通过 | **2021** |
| 失败 | **0** |
| 破坏验证 | **9 条全部抓到，0 漏，0 编译错** |
| 无害改动 | 2 条，**0 误报** |
| 产物检查 | **26 项全过** |

---

## 五、★ 本轮的三处自我纠错

### 1. 我在 `fragment.ts` 里留了一个自问注释

初版写了：

```typescript
user: ORDER.identity + 25, // 225? 不对，见下
```

**这是写代码时没想清楚。** 定案：`user = identity + 25`（= 225），
且**删掉重复的 `INSTRUCTION_ORDER` 常量表**，只留 `instructionOrder` 函数（单一真相源）。

### 2. `toSegment` 漏了 `order` 字段

测试报 `undefined !== 250`。**这是真缺陷** —— 片段有 order 但没传给 Segment，
于是装配时又回落到 kind 下标，A13 完全失效。已修。

### 3. 测试断言写反了

`order 优先于 kind` 那个测试，我最初的数值让「听 kind」与「听 order」结论相同 ——
**无法区分**。改成 `x.order = -100`（kind='tools'）vs `y`（kind='pointer'，无 order）：

```text
听 kind  → y(0) 在前
听 order → x(-100) 在前
```

**结论相反才能证明 order 真的压过 kind。** 这与第 5 步「移动 case」是同一种教训：
**测试必须能区分两种行为。**

---

## 六、留下什么

| 文件 | 变化 |
|---|---|
| `local/src/fragment.ts` | **新建**（约 260 行） |
| `local/src/assemble.ts` | Segment 加 `order?`、排序改用 order（消除枚举耦合） |
| `local/test/fragment.test.ts` | **新建**（24 个测试） |
| `.loop/fusion/break-fragment.cjs` | **新建**（9 条破坏 + 2 条无害） |
| `.loop/fusion/verify-fragment-artifacts.cjs` | **新建**（26 项检查） |

### 未做（记录）

| 项 | 为什么 | 何时 |
|---|---|---|
| 迁移 9 个现有段到新片段契约 | 现有调用方用 `{kind, text}` 字面量；迁移会动多处调用点 | 逐步，不一次改 |
| 去掉 `Segment.kind` | 破坏性改动；`kind` 仍被 UI/调试使用 | 待 UI 层迁移后 |
| `world_state` 结构化快照 | 依赖完整对象模型（I12） | K1/K6 之后 |

---

## 七、INCONCLUSIVE

| # | 项 | 为什么推不出 | 需要什么 | 本轮处理 |
|---|---|---|---|---|
| **I41** | 是否彻底去掉 `Segment.kind` | `kind` 仍被 UI 分组与调试使用；去掉要先迁移它们 | 先清点 `kind` 的所有消费方 | 本轮保留，排序已不依赖它 |
| **I42** | 9 个现有段是否都该改成片段类型 | 有些段（如 `tools`）由别的模块生成，迁移会跨模块 | 逐个确认生成方 | 逐步迁移，新代码用片段契约 |

---

## 八、验证命令

```powershell
npm run local:test                                  # 2021 pass / 0 fail
node .loop/fusion/break-fragment.cjs                # BREAK-TEST OK（9/9）
node .loop/fusion/verify-fragment-artifacts.cjs     # ARTIFACT-CHECK OK（26/26）
```
