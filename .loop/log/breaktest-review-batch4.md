# 复核第 4 批：3 个 ipc 脚本修复 + 补一个真实测试缺口（第 101 项）

**日期**：阶段二第 101 项
**来源缺口**：**`old-breaktests-unreviewed`**（第 100 项遗留：仅复核 35/82）
**性质**：**方法论级修复 + 补测试**

---

## 一、★★★★★ 本批复核结果（脚本 36-50）

| 脚本 | 结果 |
|---|---|
| `g9` / `guid` / `h1` / `h1acl` / `h2-impl` | ✅ OK |
| `h3` / `i1` / `i2` / `i3` / `i4` | ✅ OK |
| `i5` / `i5sys` / `i6` / `img` / `imgwire` | ✅ OK |
| `ipc` | ✅ OK（445s） |
| **`ipc3`** | ❌ MISMATCH |
| **`ipc4`** | ❌ MISMATCH |
| **`ipc5`** | ❌ MISMATCH |
| `ipc6` | ✅ OK |

**〔★★★★ 15 个全部通过，3 个 `ipc*` 失败。〕**

---

## 二、★★★★ `ipc3` 场景 ⑦：源码重构成 `capture_spawn_error`

### 2.1 现象
```
X [7 spawn failure ignored] anchor mismatch
```

### 2.2 ★★★★★ 根因

**〔原锚点〕** `    if spawn_result.is_err() {`

**〔★★★★ 实际源码 :1740-1755（第 92 项的 `capture_spawn_error` 改造）〕**
```rust
let spawn_error = capture_spawn_error(
    spawn_result.is_err(),
    || unsafe { GetLastError() }.0,
    || { unsafe { SetErrorMode(previous_mode); } },
);

if let Some(code) = spawn_error {
    return SpawnOutcome::Failed {
        win32_code: code,
        message: format!("CreateProcessWithLogonW 失败: Win32 {code}"),
    };
}
```

### 2.3 ★★★★ 修法（两次尝试）

**〔第一次：只替换 `if let Some(code) = spawn_error {` 一行〕**
→ **编译错误 `E0425: cannot find value 'code' in this scope`**
（块内 `win32_code: code` 和 `{code}` 都用它）

**〔★★★★ 第二次：替换**整块 6 行**〕**
```rust
if let Some(code) = spawn_error {
    return SpawnOutcome::Failed {
        win32_code: code,
        message: format!("CreateProcessWithLogonW 失败: Win32 {code}"),
    };
}
```
→ `/* 破坏：不检查 spawn_error（失败也当成成功） */`

**〔★★★ 修复后：BREAK TEST OK（10/10），抓到 `real_spawn_with_wrong_password_fails`。〕**

**〔★★★★ 教训：替换控制流时，必须包含**使用该变量的完整块**，不能只换 `if` 行。〕**

---

## 三、★★★★ `ipc4` 场景 ⑧：锚点漏了 `process` 一行

### 3.1 现象
```
X [8 session records wrong pid] anchor mismatch
```

### 3.2 ★★★★★ 根因

**〔原锚点〕**
```text
        helper_pid,
    })
```

**〔★★★★ 实际源码 :2735-2740（生产代码的 `IpcSession` 构造）〕**
```rust
Ok(IpcSession {
    write_pipe,
    read_pipe,
    helper_pid,
    process,        ← ★★★ 锚点漏了这一行
})
```

### 3.3 ★★★★ 修法

**〔完整 6 行锚点 → 破坏 `helper_pid` 为 `helper_pid.wrapping_add(1)`〕**

**〔★★★★ 修复后：BREAK TEST OK（7/7），抓到 **2 个测试**（`orchestration_success_returns_session` + `real_handshake_succeeds_with_ready`）。〕**

### 3.4 ★★★★ 关键区分：**生产代码 vs 测试代码**

**〔★★★★ 我先找到了 `:5073` / `:5151` 的 `IpcSession` 构造 —— 但那是**测试代码**。〕**

**〔★★★ 改测试代码不会让测试失败（循环论证）→ 必须改**生产代码**（`:2735`）。〕**

**〔★★★★ 判据：`#[cfg(test)]` 之前的才是生产代码。〕**

---

## 四、★★★★★ `ipc5`：两个场景 + **一个真实测试缺口**

### 4.1 场景 ⑥ 锚点不匹配

**〔原锚点〕** `Self::Peek(e) => format!("窥视管道失败: {e}"),`（0 次）

**〔★★★★ 实际源码 :2241〕** `Self::Peek(e) => e.explain(),`（第 92 项的 `PeekError::explain`）

### 4.2 场景 ⑦ 类型不匹配（E0308）

**〔原破坏〕** 交换 `R::Peek(s) => Self::Peek(s)` 与 `R::BadFrame(s) => Self::BadFrame(s)`

**〔★★★★ 为什么编译失败〕**
- `Self::Peek(PeekError)` 但 `R::BadFrame(s)` 里 `s` 是 `String`
- `Self::BadFrame(String)` 但 `R::Peek(s)` 里 `s` 是 `PeekError`
- **交换后类型不匹配**

**〔★★★ 修法：改用**类型合法但语义错**的破坏〕**
```rust
R::Peek(s) => Self::Read(s.to_string()),
R::BadFrame(s) => Self::Read(s),
```

**〔★★★★ 修复后：抓到 2 个测试。〕**

### 4.3 ★★★★★ 场景 ⑥ 暴露**真实的测试缺口**

**〔现象〕** 破坏「Peek 与 Read 共享解释」后 → **131 个测试全过**（没抓到）。

**〔★★★★ 检查后确认：确实没有测试断言 `SessionIoError::Peek` 与 `Read` 的解释不同。〕**

**〔★★★ 唯一相近的 `handshake_error_explanations_are_distinct`（:5208）测的是 `HandshakeError`，不是 `SessionIoError`。〕**

**〔★★★★★ 这是**真实的测试缺口** → **补测试**（而不是把场景标成「不可观测」）。〕**

#### 4.3.1 ★★★★ 第一版测试**不够精确**（没抓到）

**〔我写的〕**
```rust
assert_ne!(peek.explain(), read.explain());
assert!(peek.explain().contains("窥视"));
assert!(read.explain().contains("读帧"));
```

**〔★★★★ 破坏后 `peek.explain()` = `"读帧失败: 窥视管道失败: x"`〕**
- `assert_ne!` **仍成立**（与 `"读帧失败: x"` 不同）
- `contains("窥视")` **仍成立**（嵌套文本里含它）

**〔★★★ → 三个断言全过 → 没抓到。〕**

#### 4.3.2 ★★★★★ 第二版：改用**互斥**断言

```rust
assert!(peek.explain().contains("窥视"), ...);
assert!(!peek.explain().contains("读帧"), ...);   // ★ 互斥
assert!(read.explain().contains("读帧"), ...);
assert!(!read.explain().contains("窥视"), ...);   // ★ 互斥
```

**〔★★★★ 修复后：`ipc5` BREAK TEST OK（5/5），新测试被破坏抓到。〕**

**〔★★★ 教训：「断言不同」**不等于**「断言互斥」—— 嵌套文本会让 `contains` 失效。〕**

---

## 五、★★★★★ 累计发现的**七类**脚本缺陷

| # | 类型 | 修法 |
|---|---|---|
| **①** | 锚点过时 | 用源码真实文本重建 |
| **②** | 锚点漏行 | 从源码切片 |
| **③** | CRLF | 统一加 CRLF 归一 |
| **④** | hang timeout 过大 | 降到 60s |
| **⑤** | `origLen` 用错版本 | 用 `origRaw` |
| **⑥** | **替换控制流时未含使用变量的整块** | **替换完整块**（新增） |
| **⑦** | **改的是测试代码而非生产代码** | **定位 `#[cfg(test)]` 之前的**（新增） |

**〔★★★★★ ⑦ 特别重要：改测试代码不会让测试失败（循环论证）。〕**

---

## 六、★★★★ 累计进度

| 项 | 数量 |
|---|---|
| break-test 总数 | **82** |
| 已复核 | **50**（61%） |
| 发现 MISMATCH | **15**（12 + 3） |
| 修复 MISMATCH | **15** |
| 系统性缺陷修复 | **3** |
| **补齐测试缺口** | **1**（`session_io_error_peek_and_read_explanations_are_distinct`） |

**〔★★★★ Rust lib 测试：1268 → **1269**（+1）。〕**

---

## 七、遗留

| 项 | 说明 |
|---|---|
| **★★★★ 剩余 32 个脚本未复核** | ⚠️ 每个约 50-445 秒 |

### 7.1 ★★★★★ 如实标注

**〔做到〕**
- 复核 15 个脚本（36-50）→ 发现 **3 个 MISMATCH**
- 逐个诊断修复（`ipc3` 整块替换、`ipc4` 生产代码 + 完整锚点、`ipc5` 两个场景）
- **发现并补齐 1 个真实测试缺口**（并**修正了自己第一版不精确的断言**）
- 发现**两类新缺陷**（控制流整块替换、改错代码位置）
- 3 个脚本全部 `BREAK TEST OK`

**〔★★★★ 没做〕** 剩余 32 个脚本的复核。
