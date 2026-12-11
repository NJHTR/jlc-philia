# TS 侧消费退出码判定位（第 91 项）

**日期**：阶段二第 91 项
**来源缺口**：**`ts-consumes-exit-class`** —— `local/src/exit-classify.ts` 仍按退出码 125/126 判定
**源码依据**：
- Rust 侧第 89 项：`sandbox/src/exit_code.rs`（`classify_exit(code, from_sandbox)`）
- `sandbox/src/main.rs` 的失败路径：`eprintln!("jlc-sandbox: {e}")` + `EXIT_SANDBOX_FAILED`

---

## 一、★★★★★ 缺陷（与 Rust 侧第 89 项完全相同）

### 旧实现

```typescript
// exit-classify.ts:133
if (exitCode === EXIT_SANDBOX_FAILED) {          // 125
  return { class: 'sandbox-failed', exitCode, basis: 'exit-code' };
}
// exit-classify.ts:138
if (exitCode === EXIT_SANDBOX_DENIED) {          // 126
  return { class: 'denied', exitCode, basis: 'exit-code' };
}
```

**〔★★★★★ 用户命令 `exit 126` → 直接被判定为 `denied`，根本没有看 stderr 前缀。〕**

### ★★★★★ 旧测试就是「误判的活证据」

**〔`local/test/sandbox-exec-class.test.ts`〕**
```typescript
test('★★★ 退出码 126 → denied', async () => {
  const r = await run([nodeExe, '-e', 'process.exit(126)']);   // ← 用户命令
  assert.equal(r.class, 'denied');                              // ← 断言误判
});

test('★★ denied 的 hint 说明可以升权', async () => {
  const r = await run([nodeExe, '-e', 'process.exit(126)']);    // ← 用误判造场景
  assert.match(r.hint, /升权重试/);
});
```

**〔★★★★ 这些测试**主动断言了错误行为** —— 它们不是「保护正确性」，而是「锁定误判」。〕**

---

## 二、★★★★★ 旧测试的理由，以及它为什么不成立

### 旧理由（`exit-classify.test.ts:138`）

> 〔为什么离散信号优先〕**退出码由我们控制，前缀是文本、可能被伪造。**
> 两者冲突时以退出码为准。

### ★★★★★ 为什么这个理由**不成立**

**〔★★★★ 「前缀可能被伪造」是真的，但**退出码能被伪造的程度完全相同**〕**
用户命令 `exit 126` → 退出码就是 126 → 与「沙箱拒绝」**位数值完全相同**。

**〔★★★ 所以不能用「谁优先」来解决 —— 要用「哪个能证明来源」。〕**

> **两个信号都不可信；区别在于**谁与来源绑定得更紧**。**

---

## 三、★★★★★ 修法：用「来源证据」排序

### 3.1 实测事实

| 场景 | 退出码 | stderr 前缀 |
|---|---|---|
| **沙箱失败路径**（`main.rs` 的 `Err(e)`） | `125` | ✅ `jlc-sandbox: {e}` |
| **用户命令 `exit 125`** | `125` | ❌ 无 |
| **用户命令 `exit 126`** | `126` | ❌ 无 |

**〔★★★★★ → 「有前缀」几乎必然是沙箱；「无前缀的 125/126」大概率是用户命令。〕**

### 3.2 新顺序

```text
⓪ stderr 有沙箱前缀           → sandbox-failed（basis = stderr-prefix）
① 退出码 125 但无前缀         → command-failed（basis = exit-code-ambiguous）
② 退出码 126 但无前缀         → command-failed（basis = exit-code-ambiguous）
③ 无退出码                    → sandbox-failed
④ 退出码 0                    → succeeded
⑤ 其它                        → command-failed
```

**〔★★★★★ 关键：⓪ 必须在 ①② 之前 —— 这就是「前缀优先」。〕**

### 3.3 ★★★★ 保守选择：无前缀的 125/126 判 `command-failed`

**〔★★★★ 理由〕** 「把命令失败误报成沙箱失败」比反过来更危险 ——
前者会让上层以为「沙箱坏了」→ 去降级/重试/改配置。

**〔★★★ 但**保留**退出码原值** + `basis = 'exit-code-ambiguous'` → 调用方知道「这个数字不可信」。**

### 3.4 ★★★★★ 与 Rust 侧的对应关系

| | 判据 |
|---|---|
| **Rust** | 由**产生退出码的地方**显式传 `from_sandbox` |
| **TS** | 拿不到那个参数 → 用**可观测的等价信号**（stderr 前缀）推断 |

**〔★★★★ 两条路径得到同一个结论。〕**

---

## 四、★★★★★ 一处必须如实标注的**取舍**

### `denied` 这个 class 目前**不会**被 `classify` 产出

**〔★★★★ 原因〕**
- 「沙箱拒绝」当前**不打印前缀**（`main.rs` 的拒绝路径只返回 126）
- 而「用户命令 `exit 126`」也不打印前缀
- **→ 两者不可区分 → 保守归为 `command-failed`**

**〔★★★ 代价〕** `denied` 分类**失效** —— 上层不会收到「被策略拒绝」的信号。

**〔★★★★ 要真正区分，需要沙箱在**拒绝路径**也打印前缀〕**（例如 `jlc-sandbox-denied: ...`）。

**〔★★ 本项**不做**这个改动 —— 它需要同时改 Rust 侧并重新验证，属于独立的一项。〕**

**〔★★★★★ 这是**有意识的取舍**，不是疏忽。已写入测试注释与本文档。〕**

---

## 五、测试改动（1,847 个，0 失败）

### 5.1 `exit-classify.test.ts`

| 改动 | 说明 |
|---|---|
| **整节反转「退出码优先」→「前缀优先」** | 附完整理由（旧理由为何不成立） |
| 新增 `用户命令 exit 126（无前缀）-> command-failed` | ★★★★★ 核心 |
| 新增 `用户命令 exit 125（无前缀）-> command-failed` | 同理 |
| 新增 `denied 仍可识别：前缀 + 明确的拒绝消息` | ★★★ 断言「无前缀时不产出 denied」 |
| 改「验收 21」两条 | 加上前缀 → 真实的沙箱失败场景 |

### 5.2 `sandbox-exec-class.test.ts`（集成测试）

| 旧断言 | 新断言 |
|---|---|
| `process.exit(125)` → `sandbox-failed` | **`command-failed` + `basis: exit-code-ambiguous`** |
| `process.exit(126)` → `denied` | **`command-failed` + `basis: exit-code-ambiguous`** |
| `denied 的 hint`（用 `exit 126` 造） | **改为直测 `recoveryHint('denied', ...)`** |
| `sandbox-failed 的 hint`（用 `exit 125` 造） | **改为直测 `recoveryHint('sandbox-failed', ...)`** |
| `hint 带模式名`（用 `exit 126` 造） | **改为直测两条 `recoveryHint`** |

**〔★★★★★ 为什么 hint 测试改成直测〕**
它们原本**依赖误判**造场景 → 误判修掉后造不出来 →
**直测函数**才是验证 hint 的正确方式（不依赖分类路径）。

---

## 六、破坏验证（`break-test-tsexit.cjs`）

| # | 破坏 | 预期 |
|---|---|---|
| **①** | **ambiguous 分支用 `basis: 'exit-code'`**（丢失「不可信」标记） | 捕获 |
| **②** | **ambiguous 125 → `sandbox-failed`**（原错误行为） | 捕获 |
| **③** | **ambiguous 126 → `denied`**（原错误行为） | 捕获 |
| **④** | **前缀检查被移除** | 捕获 |
| ⑤ | 只改注释 | 不误报 |

**〔★★★★ 我第一版的场景 ① 是「注释换注释」→ **不改变行为** → 假场景。〕**
**〔★★★ 已修正为**真实的 basis 破坏** —— 这是「破坏验证本身也要验证」的例子。〕**

---

## 七、遗留

| 项 | 说明 |
|---|---|
| **★★★★★ `denied` 分类失效** | ⚠️ 「沙箱拒绝」不打印前缀 → 与用户 `exit 126` 不可区分 → 保守归 `command-failed` |
| **★★★★ 修法** | 让沙箱拒绝路径**也打印前缀**（如 `jlc-sandbox-denied: ...`）+ Rust 侧同步 → 独立一项 |

### 7.1 ★★★★★ 如实标注

**〔做到〕**
- `exit-classify.ts` 的顺序修正（前缀优先）
- `basis` 新增 `'exit-code-ambiguous'`
- 两套测试（单元 + 集成）**共 9 条断言**修正
- **1,847 个测试全部通过**
- 破坏验证 4/4

**〔★★★★ 没做 / 代价〕**
**`denied` 分类目前失效** —— 这是**修误判的必然代价**：
不能同时「区分沙箱拒绝」和「不误判用户 exit 126」，除非沙箱拒绝路径也带来源标记。

**→ 已如实记录，留给下一项。**
