# 诊断前缀的显式测试（第 93 项）

**日期**：阶段二第 93 项
**来源缺口**：**`ts-note-prefix-explicit`** —— 靠前缀不匹配天然排除，但无显式测试
**源码依据**：`local/src/exit-classify.ts:102`（`SANDBOX_STDERR_NOTE_PREFIX`）

---

## 一、★★★★★ 缺口：结构性保证没有测试钉住

### 1.1 三个前缀的精确值（实测）

```text
SANDBOX_STDERR_PREFIX      = "jlc-sandbox:"
SANDBOX_DENIED_PREFIX      = "jlc-sandbox-denied:"
SANDBOX_STDERR_NOTE_PREFIX = "jlc-sandbox-note:"
```

**〔★★★★ 三者在第 9 个字符处分叉：`:` / `-denied:` / `-note:` → **天然互不匹配**。〕**

### 1.2 ★★★★★ 但「天然」不等于「有保证」

**〔★★★★ 若有人把 `SANDBOX_STDERR_PREFIX` 改成 `"jlc-sandbox"`（去掉冒号）〕**
- `"jlc-sandbox-note: ..."` **会**以 `"jlc-sandbox"` 开头 → **诊断被吞**
- **→ 每一次成功（带 `job-degraded` 诊断）都被判成 `sandbox-failed`**

**〔★★★★★ 这正是**历史缺陷**（源码注释里记录过它曾经发生过）。〕**

---

## 二、★★★★ 源码现状（`hasSandboxPrefix`）

```typescript
export function hasSandboxPrefix(stderr: string): boolean {
  if (stderr === '') return false;
  for (const rawLine of stderr.split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    /*
     * 〔为什么先排除 note〕
     * 'jlc-sandbox-note:' 以 'jlc-sandbox' 开头但不以 'jlc-sandbox:' 开头
     * ——（第 6 个字符是 - 不是 :）。所以 startsWith 本来就不会误命中。
     * 这里显式写一句是为了让意图可见，避免将来有人把前缀改成
     * 'jlc-sandbox'（无冒号）时静默出错。
     */
    if (line.startsWith(SANDBOX_STDERR_NOTE_PREFIX)) continue;
    if (line.startsWith(SANDBOX_STDERR_PREFIX)) return true;
  }
  return false;
}
```

**〔★★★★ 已经有显式 `continue` —— 但**没有测试**验证它。〕**

**〔★★★ 本项的任务就是**把这个保证钉住**。〕**

---

## 三、测试（1,861 个，新增 7 个）

| 测试 | 覆盖 |
|---|---|
| **★★★★★ `诊断前缀不算失败（hasSandboxPrefix 显式排除）`** | **历史缺陷的回归测试** |
| **★★★★ `诊断前缀不算拒绝`** | 诊断也不是拒绝 |
| **★★★★★ `带诊断前缀的成功仍然判 succeeded`** | **端到端**（历史缺陷的形态） |
| **★★★★ `多条诊断都不影响分类`** | 真实场景（一次执行打多条） |
| **★★★★★ `诊断 + 真失败混合 -> 仍判 sandbox-failed`** | **关键边界** |
| **★★★★★ `三个前缀精确值（结构性保证）`** | **两两互不为前缀** |
| **★★★★ `诊断前缀在行首才算（中间不算）`** | 防伪造 |

### 3.1 ★★★★★ 最关键的测试：混合场景

```typescript
const stderr = [
  'jlc-sandbox-note: job-degraded',
  'jlc-sandbox: 保护 C:\\ws 失败',
].join('\n');
const r = classify({ exitCode: 125, stderr });
assert.equal(r.class, 'sandbox-failed', '★★★★ 混合时有真失败 -> 失败');
```

**〔★★★★ 关键边界：不能因为「有诊断」就忽略「也有真失败」。〕**
**〔★★★ 实现是逐行检查（`note` 行 `continue`，其它行照常）→ 真失败行仍会命中。〕**

### 3.2 ★★★★★ 结构性保证测试

```typescript
const all = [SANDBOX_STDERR_PREFIX, SANDBOX_DENIED_PREFIX, SANDBOX_STDERR_NOTE_PREFIX];
for (const a of all) {
  for (const b of all) {
    if (a === b) continue;
    assert.ok(!a.startsWith(b), `★★★★ ${JSON.stringify(a)} 不应以 ${JSON.stringify(b)} 开头`);
  }
}
```

**〔★★★★ 若有人改了任何一个前缀的值 → 这条立刻失败。〕**

---

## 四、破坏验证（`break-test-notep.cjs`）

| # | 破坏 | 预期 |
|---|---|---|
| **①** | **去掉 `note` 的 `continue`**（历史缺陷） | 捕获 |
| **②** | **失败前缀去掉冒号**（`"jlc-sandbox"` → 吞诊断） | 捕获 |
| **③** | **诊断前缀值改成 `"jlc-sandbox:"`** | 捕获 |
| **④** | **拒绝前缀改成 `"jlc-sandbox"`**（吞诊断） | 捕获 |
| ⑤ | 只改注释 | 不误报 |

---

## 四点五、★★★★★ 破坏验证暴露的两件事（本条最重要）

### 4.5.1 ★★★★★ `continue` 其实是**冗余防御**

**〔原破坏（场景 1 第一版）〕** 去掉 `if (line.startsWith(SANDBOX_STDERR_NOTE_PREFIX)) continue;`

**〔结果〕** **1861 passed —— 没抓到。**

**〔★★★★★ 为什么抓不到，而且**这是正确的**〕**

```text
"jlc-sandbox-note:"   第 6 个字符是 '-'
"jlc-sandbox:"        第 6 个字符是 ':'
```

**〔★★★★ 所以 `"jlc-sandbox-note:"` **根本不**以 `"jlc-sandbox:"` 开头 ->
`continue` 是**冗余的防御代码** -> 去掉它**行为完全不变** -> 抓不到是**正确的**。〕**

**〔★★★ 结论：场景 1 第一版「破坏了一份冗余代码」，不是有效破坏。〕**

### 4.5.2 ★★★★★ 改成**真实的历史缺陷形态**

**〔新破坏〕**
```typescript
// 原：note 行 continue（跳过）
if (line.startsWith(SANDBOX_STDERR_NOTE_PREFIX)) continue;
// 破：note 行直接 return true（当成失败）
if (line.startsWith(SANDBOX_STDERR_NOTE_PREFIX)) return true;
```

**〔★★★★ 这才是历史缺陷的真实形态〕** 诊断被当成失败 ->
**每一次成功都被判成 `sandbox-failed`**。

**〔★★★ 实测：抓到 15 个测试〕** 包括：
- `诊断前缀不算失败（hasSandboxPrefix 显式排除）`
- `带诊断前缀的成功仍然判 succeeded`
- `诊断前缀既不是拒绝也不是失败`

### 4.5.3 ★★★★★ 教训

> **「破坏没被抓到」有两种可能：**
> 1. **测试有缺口**（需要补测试）
> 2. **破坏的不是有效代码**（改的是冗余/等价代码，行为不变）
>
> **必须先判断是哪一种，再决定动测试还是动破坏。**
> **本项属于第 2 种 —— 若盲目去「补测试」让它抓到，就会写出一条断言冗余代码行为的测试。**

### 4.5.4 ★★★★ 一个偶发失败（如实记录）

**〔现象〕** 有一次 `npm run local:test` 报 `# pass 1860 / # fail 1`。

**〔★★★★ 复测〕** 连跑 3 次：**1861 / 1861 / 1861，全 0 失败**。

**〔★★★ 结论〕** **偶发**（集成测试跑真实沙箱，有时序波动）->
**不是本项引入**，属于**已知的测试稳定性问题** -> 如实记录，不掩盖。

## 五、遗留

| 项 | 说明 |
|---|---|
| **★★ Rust 侧的 `note` 前缀** | ⚠️ `sandbox/src/exit_code.rs` 的 `stderr_says_failed` 里 `"jlc-sandbox: "` 含**空格** → `"jlc-sandbox-note: "` 不以它开头 → 天然排除；已有测试 `note_prefix_is_neither` |

### 5.1 ★★★★★ 如实标注

**〔做到〕**
- 7 个 TS 测试（含历史缺陷回归、端到端、混合边界、结构性保证）
- 4 个破坏场景
- **1,861 个 TS 测试全过**

**〔★★★★ Rust 侧已有对应测试〕** `note_prefix_is_neither`（第 92 项）→
**两侧都有显式保证。**

**〔★★★ 本项是「补遗留」，不是新增能力 —— 但它把一条**靠巧合成立**的结构性质变成了**有测试的保证**。〕**
