# 复核第 3 批：`origLen` 系统性 bug + 4 个脚本修复（第 100 项）

**日期**：阶段二第 100 项
**来源缺口**：**`old-breaktests-unreviewed`**（第 99 项遗留：仅复核 25/82）
**性质**：**方法论级修复** —— 修复的是**验证工具本身**

---

## 一、★★★★★ 本批复核结果（脚本 26-35）

| 脚本 | 结果 |
|---|---|
| `g3` / `g4wire` / `g5` / `g6` / `g8f` | ✅ OK |
| **`g1p`** | ❌ MISMATCH（场景 ⑦ 锚点） |
| **`g2`** | ❌ MISMATCH（**恢复异常**） |
| **`g4`** | ❌ MISMATCH（**恢复异常**） |
| **`g8`** | ❌ MISMATCH（场景 ① 锚点） |

---

## 二、★★★★★ 最重要的发现：`origLen` 用了**错误的版本**

### 2.1 `g2` 的现象

```
⚠ 恢复异常：115123 vs 112285    ← 每次 withFile 都报
[文件完整性] 115123 字节（基线 112285）→ ❌
```

**〔★★★★ 差值 **2838** 字节 —— 正是 CRLF 与 LF 的长度差（2838 行 × 1 字节）。〕**

### 2.2 ★★★★★ 根因

**〔第 98 项批量加 CRLF 归一时的**副作用**〕**

```javascript
const origRaw = fs.readFileSync(SRC, 'utf8');        // ← CRLF（115123）
const orig = origRaw.replace(/\r\n/g, '\n');         // ← LF（112285）
const origLen = Buffer.byteLength(orig, 'utf8');     // ★ 错：LF 长度
...
fs.writeFileSync(SRC, origRaw, 'utf8');              // ← 恢复的是 CRLF
if (now !== origLen) console.log('恢复异常');        // ★ 永远不等 -> 假告警
```

**〔★★★★★ 三个后果〕**
1. **假告警**（每次 `withFile` 都报「恢复异常」）
2. **完整性判读恒为 `false`** → 判读失败
3. **真实的不完整会被掩盖**（因为永远报异常，真异常看不出）

### 2.3 ★★★★★ 修法

```javascript
const origLen = Buffer.byteLength(origRaw, 'utf8');   // ← 用 origRaw
```

**〔★★★★ 批量修复：**50 个脚本**成功，0 失败。〕**

**〔★★★ 修复后：`origLen` 已修正 **52** 个（含之前手写的 2 个），仍有 bug **0**。〕**

### 2.4 ★★★★ 顺带修复了 `g4`

**〔`g4` 之前也是 MISMATCH（恢复异常同样 2838 字节差）→ `origLen` 修复后**直接通过**：〕**
```
[integrity] 82459 vs 82459 -> OK
BREAK TEST OK   （8/8 捕获）
```

---

## 三、★★★★ 场景 ⑦（`g1p`）：锚点漏行了 24 行注释

### 3.1 现象

```
✗ [⑦ ★★ 先写 DACL 再写日志（失败方向变危险）] 锚点不匹配
```

### 3.2 ★★★★★ 根因

**〔原锚点假设〕**
```rust
    /* ── ③ 写 DACL（DENY_ACCESS） ── */
    backend.write_deny_ace(path, sid, kind)?;
```

**〔★★★★ 实际源码〕**
```text
:356  /* ── ③ 写 DACL ── */
:357-380  /* 24 行注释（解释「用返回值判断」的修复） */
:381  let added = backend.write_deny_ace(path, sid, kind)?;   ← 表达式，不是语句
:383-387  Ok(if added { Added } else { AlreadyPresent })
```

**〔★★★ 两个变化：① 插入 24 行注释；② 语句变成表达式。〕**

### 3.3 ★★★★ 修法：改用**按行号切片 + marker 自检**

```javascript
function sliceLines(from, to, marker) {
  const srcLines = orig.split('\n');
  const slice = srcLines.slice(from - 1, to);
  if (marker && !slice.join('\n').includes(marker)) return '';   // ★ 自检
  return slice.join('\n');
}
```

**〔★★★★ 用例〕`sliceLines(345, 387, '先写持久日志')`**
- 按行号取整段（**含那 24 行注释**）
- **marker 自检**：若首段不含「先写持久日志」→ 返回空串 → 报「锚点不匹配」（**不静默替换错位置**）

**〔★★★ 这是本项目**第一次用「行号切片 + marker 自检」** —— 比字符串锚点更稳健。〕**

### 3.4 ★★★★ 中间踩的坑：切片范围不足

**〔第一版 `sliceLines(345, 381)`〕** 只切到 `let added = ...;`，
**原有的 `Ok(if added {...})`（:383-387）没被替换 → 重复出现两次 → 编译错误。**

**〔★★★★ 修法：`sliceLines(345, 387)`（含尾部 `})`）。〕**

---

## 四、★★★★ 场景 ①（`g8`）：源码重构成 `.ok()`

**〔原锚点〕** `if let Ok(computer) = std::env::var("COMPUTERNAME") {`

**〔★★★★ 实际源码 :471〕**
```rust
let short = std::env::var("COMPUTERNAME").ok();
```

**〔★★★ 修法：锚点改用实际代码，破坏为 `let short: Option<String> = None;`。〕**

---

## 五、★★★★★ 累计发现的**五类**脚本缺陷

| # | 类型 | 表现 | 修法 |
|---|---|---|---|
| **①** | **锚点过时** | 源码演进（API 改、注释编号顺移、语句变表达式） | 用源码真实文本重建 |
| **②** | **锚点漏行** | 手工抄注释块时漏行 | **从源码切片**（第 3 次踩） |
| **③** | **CRLF** | 多行锚点 `\n` vs `\r\n` | 统一加 CRLF 归一 |
| **④** | **hang timeout 过大** | 8 场景 × 240s = 1920s | 降到 60s |
| **⑤** | **`origLen` 用错版本** | LF 长度 vs CRLF 恢复 → 假告警 + 判读恒 false | 用 `origRaw` |

**〔★★★★★ ⑤ 是本轮最重要的发现 —— 它让 **52 个脚本**的完整性判读**一直为假**。〕**

---

## 六、★★★★ 累计进度

| 项 | 数量 |
|---|---|
| break-test 总数 | **82** |
| 已复核 | **35**（43%） |
| 发现 MISMATCH | **12**（8 + 4） |
| 修复 MISMATCH | **12** |
| 系统性缺陷修复 | **3**（CRLF 100% + hang timeout + `origLen`） |

---

## 七、遗留

| 项 | 说明 |
|---|---|
| **★★★★ 剩余 47 个脚本未复核** | ⚠️ 每个约 50-530 秒 |

### 7.1 ★★★★★ 如实标注

**〔做到〕**
- 复核 10 个脚本（26-35）→ 发现 **4 个问题（其中 2 个是 `origLen` bug）**
- **发现并修复 `origLen` 系统性 bug**（52 个脚本受影响）
- `g1p`：引入**行号切片 + marker 自检**（更稳健的锚点方式）
- `g8`：锚点改成实际代码
- 4 个脚本全部判读 `true`

**〔★★★★ 没做〕** 剩余 47 个脚本的复核。

**〔★★★ 特别提示：`origLen` bug 影响 52 个脚本，但它们**之前已复核通过的**（如 `exitc`/`aclrep`/`wsid`）**
**是因为**没有 `origLen` 检查**或**判读不依赖它** → 修复后**只会更可信**，不会变差。〕**
