# 源码污染清理 + 检测器（第 105 项）

**日期**：阶段二第 105 项
**来源**：`cli-not-using-lib` 复核时**意外发现**源码污染
**性质**：**真实缺陷修复 + 防回归机制**

---

## 一、★★★★★ 意外发现：`win_quote.rs:30` 有破坏残留

### 1.1 现象

**〔复核 `cli-not-using-lib` 时，我看到：〕**
```rust
pub fn quote_windows_arg(arg: &str) -> String { /* harmless */
```

**〔★★★★★ 这是 `break-test-winq`「无害改动」场景的**赃物** —— 它**提交进了 HEAD**！〕**

### 1.2 ★★★★★ 怎么进去的

**〔`break-test-winq` 的「无害改动」场景：〕**
```text
① orig = 读源码（当时已含标记？）
   ↓
② modified = 加上 `/* harmless */`
   ↓
③ 跑测试（132 通过 —— 确实无害）
   ↓
④ finally: 写回 orig
```

**〔★★★★ 若第 ① 步读到的 `orig` **已经含标记**（上一次运行残留）→ 第 ④ 步写回的就是**带标记的版本** → **污染固化**。〕**

**〔★★★ 这正是第 103 项记录的「并发/中断残留」问题的延续。〕**

### 1.3 ★★★★★ 为什么测试没抓到

**〔★★★★ 这个标记**完全无害**（只是一行注释）→〕**
- `cargo test` 全过
- `[integrity]` 检查通过（因为它就是「原始」长度）
- **→ 无人发现**

**〔★★★ 这是最危险的一类缺陷：**不报错、不失败、静默累积**。〕**

### 1.4 ★★★★ 提交历史确认

```text
git log -S'/* harmless */' -- sandbox/src/win_quote.rs
→ 991ae53 fix(win-quote): ... 修命令注入（第 88 项）
```

**〔★★★★ 即第 88 项的提交就带进去了 —— 已经**存在 17 项之久**。〕**

---

## 二、★★★★★ 修法

### 2.1 清理（当场）

```rust
// 前
pub fn quote_windows_arg(arg: &str) -> String { /* harmless */
// 后
pub fn quote_windows_arg(arg: &str) -> String {
```

**〔★★★★ `win_quote` 23 个测试全过 → 确认清理无副作用。〕**

### 2.2 ★★★★★ 建立**持久化检测器**

**〔`.loop/fusion/check-source-contamination.cjs`〕**

| 检测的标记 | 来源 |
|---|---|
| `/* harmless */` | 「无害改动」场景 |
| `/* 破坏` | 破坏注释 |
| `if false {` | 破坏短路 |
| `Ok::<(), windows::core::Error>(())` | 破坏 `CancelSynchronousIo` |
| `helper_pid.wrapping_add(1)` | 破坏 session pid |

**〔★★★★ 扫描范围〕** `sandbox/src` / `sandbox/tests` / `local/src` / `local/test`

**〔★★★ 输出〕** 有则**退出码 1** + 列出 `文件:行号 [原因]`

### 2.3 ★★★★ 血缘：这是第 5 类「验证工具缺陷」的延伸

**〔★★★★ 前四类（CRLF / `origLen` / timeout / 并发）都是「工具失效」；〕**
**〔★★★ 这一类是「工具**污染被验证对象**」—— 更隐蔽。〕**

---

## 三、★★★★ 破坏验证（`break-test-contam.cjs`）

| 场景 | 注入 | 期望 |
|---|---|---|
| **基线** | 无 | **必须 clean（0 marks）** |
| **①** | `/* harmless */` | **必须检出** |
| **②** | `/* 破坏：测试 */` | **必须检出** |
| **③** | `if false { return String::new(); }` | **必须检出** |
| **④** | `// item105 harmless real change`（合法注释） | **不得误报** |

**〔★★★★ 实测结果〕**
```text
[baseline] status=0 clean=true              PASS
[1 harmless marker]        status=1 detected=true   PASS
[2 break comment]          status=1 detected=true   PASS
[3 if false short-circuit] status=1 detected=true   PASS
[4 harmless real comment]  status=0 detected=false  PASS
[after restore] status=0 clean=true
[integrity] 19525 vs 19525 -> OK
BREAK TEST OK
```

**〔★★★★ 3/3 全捕获 + 无害改动不误报 + 完整性 OK。〕**

---

## 四、★★★★★ 顺带核实：`cli-not-using-lib` **已解决**

### 4.1 现状实测

| 指标 | 值 |
|---|---|
| `main.rs` 里 `use jlc_sandbox::` | **6 处**（`write_sid` / `acl_repair` / `recon` / `exit_code`×2 / `process_tree`） |
| `lib.rs` 模块数 | **40** |
| `main.rs` 行数 | 1805 → **1693**（-112） |

**〔★★★★ `acl_repair` / `recon` **已经在 lib 里**（`lib.rs` 第 17、18 项）——〕**
**〔★★★ gap 描述是**过期的**。〕**

### 4.2 ★★★★ `main.rs` 剩余「纯」函数盘点（23 个顶层 fn）

**〔10 个被判「纯」，但全部是：〕**

| 函数 | 行数 | 实质 |
|---|---|---|
| `workspace_write_sid` / `temp_write_sid` / `str_to_wide` / `to_wide` | **各 1 行** | **调用库的别名** |
| `quote` / `map_exit_code` | 各 3 行 | **调用库的别名** |
| `build_batch_command_line` | 21 行 | **调用库的 `cmd_script_command_line`**（不重复实现） |
| `powershell_exe` | 3 行 | 返回 `"powershell.exe"` |
| `json_line` | 3 行 | `serde_json` 一行封装 |
| `_unused` | 1 行 | 占位 |

**〔★★★★ **没有一个函数重复实现库的逻辑** —— `cli-not-using-lib` 的实质已解决。〕**

---

## 五、★★★★ 遗留

| 项 | 说明 |
|---|---|
| **★★★ `powershell_exe` / `json_line` 仍在 bin** | ⚠️ 各 3 行，价值极低；移入库的收益 < 成本 |

### 5.1 ★★★★★ 如实标注

**〔做到〕**
- **发现**源码污染（`win_quote.rs:30`，已存在 17 项）
- **清理**（23 个测试全过）
- **建立检测器**（5 类标记 + 扫描 4 个目录）
- **破坏验证**（3/3 捕获 + 不误报 + `BREAK TEST OK`）
- **核实** `cli-not-using-lib` 已解决（6 处 `use jlc_sandbox`，无重复实现）

**〔★★★★ 没做〕**
- 未把 `powershell_exe` / `json_line` 移入库 —— **收益过低**（3 行各），如实记录。

**〔★★★ 关键：**这不是「破坏验证通过」，而是「破坏验证污染了源码」** —— 一个此前未意识到的缺陷类别。〕**
