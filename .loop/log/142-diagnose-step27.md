# 第 142 轮 · 第 27 步：诊断与自修复（§9.4）—— 三条坑写进代码

> 设计文档 §56。

## 产出

- `local/src/sandbox-diagnose.ts`（约 330 行）
- 21 条测试 + 破坏验证 5 条

## ★★★ 三条坑 → 三条可检查的代码

### ① deny ACE 的存在本身不能确立因果

`Finding.deny-ace-present` 的 `actionable` **恒为 `false`** —— 即使 `isExpected: false` 也不修。

「绝不」清单里有 `delete-deny-ace`。删除 deny 必须**人工确认**。

### ② 必须非受限运行 → 本模块只判定，不执行

受限令牌写不了 DACL，会把自身限制报成「缺失权限」。

### ③ 信任 `verification`，不信 `completed`

```ts
export function repairSucceeded(v: RepairVerification): boolean {
  return v.verified;   // completed 完全不参与
}
```

> `SetNamedSecurityInfoW` 返回成功**不代表**权限真的变了。
> 若判成成功，调用方会继续用一个实际没权限的目录，**然后在别处神秘失败**。

## ★★ `--allow-root` 按分隔符而非前缀

```ts
return t.startsWith(root + sep);
```

朴素的 `startsWith` 会把 `C:\ws2` 判成在 `C:\ws` 内 —— **那是越界**。破坏 ④ 抓到 2 条。

## ★★★ `NEVER_DO` 目前是形式上的防护（如实记）

破坏「不过滤 `NEVER_DO`」**抓不到** —— 原因是结构性的：

| 事实 | 后果 |
|---|---|
| `RepairAction` 只有两种合法形态 | —— |
| `violatesNeverDo` 两个分支**都返回 null** | **永远返回 null** |
| 过滤从不改变结果 | **不可观测** |

按诚实原则删掉那条破坏，并把事实写进文档 —— 不假装它有防护作用。

## ★★ 破坏 ⑥ 抓不到 —— 这次是用例没造对

原测试没传 ACL 观察，删掉 `return` 后行为恰好相同。修法：故意传一个可修的 `missingWriteDac`。

> **破坏抓不到时，先分辨「代码不可观测」还是「用例没造对」。**

## 验证

```text
sandbox-diagnose   21/21
全量测试           1,755 / 1,754 / 0
破坏验证           5/5
```

---

> 本文件由第 154 轮的补齐脚本生成 —— 这些轮次的原始记录写在了
> `docs/permission-sandbox-design.md` 的 §54–§67，这里提炼为逐轮日志。
