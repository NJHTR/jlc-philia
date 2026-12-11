# Windows 命令行引号修复（第 88 项）

**日期**：阶段二第 88 项
**来源缺口**：**`main.rs` 的 `quote()` 有四个真实缺陷** + **`build_batch_command_line` 有命令注入风险**
**源码依据**：
- **codex `winutil.rs:76-112`**（`quote_windows_arg` —— CRT 规则）
- **codex `cmd_script.rs:6-19`**（`cmd_script_command_line` —— `/s` 规则）
- codex `winutil.rs:116-124`（`argv_to_command_line`）

---

## 一、★★★★★ 缺陷一：`quote()` 的 CRT 规则不完整

### 1.1 旧实现

```rust
fn quote(s: &str) -> String {
    if !s.contains(' ') && !s.contains('\t') && !s.contains('"') {
        return s.to_string();
    }
    format!("\"{}\"", s.replace('"', "\\\""))
}
```

### 1.2 ★★★★★ 四个真实缺陷

| # | 缺陷 | 后果 |
|---|---|---|
| **①** | **空串不加引号** | 空参数在命令行里**消失** → 后续参数**整体前移一位** → 语义完全错乱 |
| **②** | **`\n` / `\r` 不加引号** | 裸换行被 CRT 当**分隔符** → 一个参数**被拆成两个** |
| **③** | **引号前的反斜杠不加倍** | `a\"b` 拼成 `"a\"b"` → 解析成 `a"b` → **引号进到参数里** |
| **④** | **结尾反斜杠不加倍** | `a\` 拼成 `"a\"` → 收尾引号**被转义** → **参数不闭合，后续全乱** |

### 1.3 ★★★★★ codex 的正确实现（`winutil.rs:76-112`）

```rust
let needs_quotes = arg.is_empty()
    || arg.chars().any(|c| matches!(c, ' ' | '\t' | '\n' | '\r' | '"'));
...
'\\' => backslashes += 1,
'"' => {
    quoted.push_str(&"\\".repeat(backslashes * 2 + 1));   // ★ 2n+1
    quoted.push('"');
    backslashes = 0;
}
...
if backslashes > 0 {
    quoted.push_str(&"\\".repeat(backslashes * 2));        // ★ 2n
}
```

**〔★★★★ 三条规则，缺一不可（本项目逐行照抄）。〕**

---

## 二、★★★★★ 缺陷二（更严重）：命令注入

### 2.1 路径

```
用户参数 → resolve_script_command → build_batch_command_line → cmd.exe /d /c <string>
```

### 2.2 ★★★★★ 问题

**〔旧实现〕**
```rust
fn build_batch_command_line(command: &[String]) -> String {
    command.iter().map(|p| quote(p)).collect::<Vec<_>>().join(" ")
}
```

**〔★★★★★ 逐参数 CRT 转义后拼接 → 结果交给 `cmd /d /c <string>` →**
**cmd.exe **会再解析一遍**这条字符串。〕**

| 字符 | 在 cmd.exe 里的含义 |
|---|---|
| **`&`** | **命令分隔符** → `npm install x & calc.exe` 会**执行两条命令** |
| `\|` | 管道 |
| `>` `<` | 重定向 |
| `%VAR%` | 环境变量展开 |
| `^` | 转义符 |
| `(` `)` | 命令组 |

**〔★★★★ 而 `quote` 只保护空格/制表/引号 —— **完全不保护这些元字符**。〕**

**〔★★★ → `jlc-sandbox --policy ... -- npm.cmd install "x & calc.exe"` 会**注入**。〕**

### 2.3 ★★★★★ codex 的解法：`/s` 开关

**〔`cmd_script.rs:6-19`〕**
```rust
Some(format!(r#""{program}" /s /c "{script}""#))
```

**〔codex 注释原文〕**
> The script is shell syntax. CRT argument escaping would introduce
> literal backslashes before its quotes. With `/s`, cmd strips exactly
> the outer pair.

**〔★★★★★ 两种做法对比〕**

| | 做法 | 结果 |
|---|---|---|
| **错**（旧） | 逐参数 CRT 转义再拼 | 引号前出现**字面反斜杠**；cmd 元字符未保护 |
| **对**（新） | `"cmd.exe" /s /c "<整条脚本>"` | cmd **只剥最外层一对引号** |

**〔★★★ 为什么不引入注入〕** 外层是**一对引号**包住整条脚本 → `/s` 只剥最外层 →
内层原样交给脚本解释器 → **与 codex 完全一致**。

---

## 三、★★★★ 实现：抽成库模块 `win_quote`

### 3.1 为什么单独一个模块

**〔★★★★ 两套不同的规则，混在一起会出错〕**
1. **CRT / `CommandLineToArgvW` 规则** —— "argv 数组 → 命令行字符串"
2. **`cmd.exe` 脚本规则** —— "已经是一条 shell 脚本字符串"
   **CRT 转义在这里是错的**（会把引号前塞进字面反斜杠）

### 3.2 API

```rust
pub fn quote_windows_arg(arg: &str) -> String          // CRT 规则（单参数）
pub fn argv_to_command_line(argv: &[String]) -> String // CRT 规则（数组）
pub fn cmd_script_command_line(argv: &[String]) -> Option<String>  // cmd /s 规则
pub fn is_cmd_invocation(argv: &[String]) -> bool
```

### 3.3 ★★★★ `cmd_script_command_line` 的拒绝条件（照 codex）

- 不是恰好 `[cmd, /c, script]` 三个元素
- `program` 不是 `cmd.exe` / `cmd`（不区分大小写，取 **basename**）
- `switch` 不是 `/c`
- **`program` 含 `"`** —— 会**提前闭合外层引号** → **注入**
- **`script` 含 NUL** —— CRT 字符串**在 NUL 处截断** → 命令被截短

---

## 四、测试（1,208 个，新增 23 个）

### 4.1 `quote_windows_arg`

| 测试 | 覆盖 |
|---|---|
| `simple_args_are_not_quoted` | 无特殊字符 → 原样 |
| `spaces_force_quotes` | 含空格 → 加引号 |
| **★★★★★ `empty_arg_is_quoted`** | **空串必须加引号** |
| **★★★★★ `newline_and_cr_force_quotes`** | **`\n`/`\r`/`\t` 必须加引号** |
| `quote_inside_arg_is_escaped_with_backslash` | n=0 → 1 个反斜杠 |
| **★★★★★ `backslash_before_quote_is_doubled`** | **n=1 → 3 个反斜杠** |
| `trailing_backslashes_are_doubled` | 结尾加倍 |
| **★★★★★ `trailing_backslash_inside_quotes_is_doubled`** | **`" x\` → `" x\\"`** |
| `argv_to_command_line_joins_with_spaces` | 数组拼接 |
| `argv_to_command_line_empty` | 空数组 |

### 4.2 `cmd_script_command_line`

| 测试 | 覆盖 |
|---|---|
| **★★★★★ `cmd_invocation_uses_slash_s`** | **必须带 `/s`** |
| `cmd_path_with_directory_works` | basename 判断 |
| `cmd_name_is_case_insensitive` | `CMD.EXE` / `Cmd` / `cmd` |
| **★★★★ `switch_must_be_slash_c`** | `/k` `/K` `-c` `c` 都拒绝 |
| `non_cmd_program_returns_none` | powershell 拒绝 |
| `wrong_arity_returns_none` | 元素数不对拒绝 |
| **★★★★★ `quote_in_program_returns_none`** | **含引号拒绝（注入防护）** |
| **★★★★★ `nul_in_script_returns_none`** | **含 NUL 拒绝（截断防护）** |
| `is_cmd_invocation_matches` | 辅助判断 |

### 4.3 ★★★★★ 与旧实现对比（证明修复的必要性）

| 测试 | 证明 |
|---|---|
| **`new_impl_fixes_empty_arg`** | 旧：`""` → 空；新：`""` → `""""` |
| **`new_impl_fixes_newline_arg`** | 旧：不加引号；新：加 |
| **`new_impl_fixes_trailing_backslash`** | 旧：`" x\"`（**不闭合**）；新：`" x\\"` |
| **`new_impl_fixes_backslash_before_quote`** | 新实现反斜杠更多（`2n+1`） |

**〔★★★★★ 这四条测试**同时把旧实现的缺陷固化** —— 防止有人改回去。〕**

---

## 五、破坏验证（`break-test-winq.cjs`）

| # | 破坏 | 预期 |
|---|---|---|
| **①** | **空串不加引号**（旧缺陷） | 捕获 |
| **②** | **`\n` 不加引号**（旧缺陷） | 捕获 |
| **③** | **引号转义只用 1 个反斜杠**（旧缺陷） | 捕获 |
| **④** | **结尾反斜杠不加倍**（旧缺陷） | 捕获 |
| **⑤** | **丢掉 `/s`** | 捕获 |
| **⑥** | **不再拒绝 program 里的引号**（注入） | 捕获 |
| **⑦** | **不再检查 `/c`** | 捕获 |
| ⑧ | 只改注释 | 不误报 |

**〔★★★★ 另外验证接线〕** `quote` 用库函数 / `cmd` 用库函数

---

## 五点半、★★★★★ 破坏验证暴露的两个问题（本轮最有价值的部分）

### 5.5.1 ★★★★★ 问题一：测试**隔离不彻底**（真实测试缺口）

**〔场景 6〕** 去掉 `program.contains(['"', '\0'])` 检查 → **测试仍 23 passed（没抓到）**。

**〔★★★★★ 根因〕** 我的测试原本用 `cmd".exe` 作为 program ——
但那会**先被名称检查拒绝**（basename `cmd".exe` ≠ `cmd.exe`）→
**走不到引号检查** → 去掉引号检查时测试自然仍通过。

**〔★★★★ 修法〕** 改用 `C:\a"b\cmd.exe` ——
basename 仍是 `cmd.exe`（**通过名称检查**），但**整体含引号** →
**只有引号检查能拒绝它**。

**〔★★★ 并且加了一条前置断言「隔离前置检查」〕**
```rust
let name = prog.rsplit(['/', '\\']).next().unwrap();
assert_eq!(name, "cmd.exe", "★★★★ basename 必须是 cmd.exe（隔离前置检查）");
```

**〔★★★★★ 修好后实测〕** 破坏版 = `FAILED 22 passed, 1 failed` →
`quote_in_program_returns_none ... FAILED` → **抓到了**。

**〔★★★ 这是一次真实的测试缺口发现：**一个断言通过了，但不是因为它该测的逻辑生效**〕**

### 5.5.2 ★★★★★ 问题二：破坏验证脚本会**覆盖并发修改**

**〔现象〕** 我把测试修好（读回校验 `true`），跑了破坏验证，
**之后**再读源码 —— **测试又变回旧版本了**。

**〔★★★★★ 根因〕** `break-test-*.cjs` 的 `withFile()` 在 `finally` 里：
```js
fs.writeFileSync(SRC, orig, "utf8");   // orig 是**脚本启动时**读的
```
**〔★★★ → 若脚本启动后源码被（我）修改，脚本结束时会用**旧内容覆盖**新内容。〕**

**〔★★★★ 本轮的具体时序〕**
1. 我修好测试（写入成功）
2. **另一个仍在运行的破坏验证**（更早启动、读的是旧内容）**结束** →
3. 它的 `finally` 把**旧内容写回** → **我的修复被静默覆盖**

**〔★★★★★ 教训（写进方法论）〕**
> **破坏验证运行期间不要修改被测源码。**
> 若必须修，**先确认所有破坏验证都结束**（`job_list` / `check-breaktest-state`），
> 再改、再**读回校验**、最后才跑破坏验证。

**〔★★★ 本轮已落地的防护〕**
- 每次写源码后**读回校验**（`includes` 三重断言）
- 写之前**用行定位**代替字符串锚点（避开 `\0` / `\"` 的转义层数陷阱）
- 跑破坏验证前**确认无其他脚本在跑**

### 5.5.3 ★★★★ 问题三：校验脚本又一次误判（第三次）

**〔现象〕** `[wiring] old impl gone: false` —— 但代码里已经没有旧实现。

**〔★★★★ 根因〕** 判据用裸 `includes` → 命中了 `main.rs` **注释里记录旧实现**的说明文字。

**〔★★★ 修法〕** 加 `hasCode()` 跳过注释行（与 `acl_repair` 那次同一类问题）。

**〔★★★★ 这已是第三次「核验脚本报错先怀疑脚本本身」。〕**

## 六、遗留

| 项 | 说明 |
|---|---|
| **★★★★ `cmd.exe` 元字符仍未逐个转义** | ⚠️ 但 codex 的做法是**用 `/s` 而不是转义** —— 我们照抄了 |
| **★★★ `resolve_script_command` 本身无测试** | ⚠️ 需 `probe_with_pathext`（真实文件系统） |
| **★★ 其余 CLI 纯逻辑仍无测试** | ⚠️ `classify_script` / `map_exit_code` / `descendants_of` |

### 6.1 ★★★★★ 如实标注

**〔做到〕**
- CRT 规则**完整**（三条规则，逐行照 codex）
- `cmd /s` 方式（逐行照 codex）
- 23 个测试（含 4 条「对比旧实现」）
- **`main.rs` 的 `quote` / `build_batch_command_line` 已接入库**

**〔★★★★ 没做〕**
**`resolve_script_command` 的端到端测试** —— 它需要 `probe_with_pathext`
（真实文件系统探测）→ 依赖环境。

**〔★★★ 但引号规则这个最容易出错的部分，现在是**逐行照抄 codex + 23 个测试**。〕**

---

## 七、下一步

| 优先级 | 项 | 理由 |
|---|---|---|
| **高** | **`classify_script` / `map_exit_code` 的测试** | 纯逻辑，可直接测 |
| 中 | `descendants_of` 的测试 | 需构造进程树 |
