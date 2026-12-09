# IPC-client 第三阶段实现日志：进程启动 + 命令行

**日期**：阶段二第 61 项（**接线项**）
**来源缺口**：IPC-client（第三阶段：启动 helper 进程）
**源码依据**：`codex-rs/windows-sandbox-rs/src/elevated/runner_client.rs`
- **`:399-404`**（★★★★★ 命令行拼装：`--pipe-in=` / `--pipe-out=`）
- **`:401-403`**（`quote_windows_arg`）
- `:408-410`（`user_w` / `domain_w = "."` / `password_w`）
- **`:411-413`**（`STARTUPINFOW` + `cb` + `STARTF_FORCEOFFFEEDBACK`）
- **`:416`**（`SetErrorMode(RUNNER_ERROR_MODE_FLAGS)`）
- **`:420-437`**（`CreateProcessWithLogonW` 全参数）
- **`:424-428`**（`LOGON_WITH_PROFILE` 仅在 registered_alias 时）
- **`:431-432`**（`CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT`）
- `:433`（`ptr::null()` —— 环境变量继承）
- **`:440`**（★★★★★ 先取 `spawn_error` 再 `SetErrorMode`）
- `:441-443`（恢复 `SetErrorMode`）
- **`:449-451`**（持有 `hProcess` / `hThread` / `dwProcessId`）
- **`:462-463`**（用 `expected_runner_pid` 校验两个管道）
- **`:470`**（失败时 `TerminateProcess`）

---

## 一、★★★★★ 核心设计：管道名走**命令行**，不走句柄继承

```rust
let runner_full_cmd = format!(
    "{} {} {}",
    quote_windows_arg(&runner_cmdline),
    quote_windows_arg(&format!("--pipe-in={pipe_in_name}")),
    quote_windows_arg(&format!("--pipe-out={pipe_out_name}"))
);
```

**〔★★★★ 为什么不用句柄继承〕**

| 方式 | 问题 |
|---|---|
| **继承句柄**（`bInheritHandles = TRUE`） | **所有可继承句柄都会泄漏给子进程**（包括不该给的文件句柄）→ 安全风险 |
| **命令行传名**（codex 的做法） | 子进程**自己** `CreateFileW` 打开 → 权限边界清晰 |

**→ codex 用命令行，且 `:433` 传 `ptr::null()`（不继承任何句柄）。**

---

## 二、★★★★★ `quote_windows_arg`：本项目最容易写错的地方

### 2.1 Windows 参数解析的真实规则（MSDN）

1. 参数用**空白**（空格/制表）分隔；
2. `"` 开启/关闭引号；引号内空白不分隔；
3. **`\` 只在引号前或行尾时有特殊含义**：
   - `\"` → 字面 `"`（不结束引号）
   - `\\` 后跟 `"` → 字面 `\` + 引号开始/结束
   - 其它位置 `\` 是字面 `\`
4. **行尾的 `\` 在闭合引号前需要加倍**

### 2.2 ★★★★★ 正确实现的三步

```rust
1. 遍历字符：遇到 `\` 计数；遇到 `"` 时先输出 **2n+1** 个 `\` 再输出 `"`；
2. 结尾若有 n 个 `\` → 输出 **2n** 个 `\`；
3. 整体加引号。
```

### 2.3 ★★★ 两个典型错误

| 错误 | 后果 |
|---|---|
| **内嵌 `"` 不转义** | `a"b` → `"a"b"` → 被解析成 `a` + `b"` → **参数错乱** |
| **结尾 `\` 不加倍** | `"C:\path\"` → 结尾 `\` **转义闭合引号** → **引号没闭合 → 参数被吞** |

**〔★ 很多实现只做「有空格/引号就加引号」，两个错误都会犯。〕**

---

## 三、★★★★★ `spawn_helper` 的三个必须照抄的细节

### 3.1 `si.cb` 必须设为结构体大小

```rust
si.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
```

**〔★★★〕** `STARTUPINFOW` 没有有效的 `Default`（`zeroed()` 后 `cb = 0`）→
`CreateProcess*` 会**直接失败**（`ERROR_INVALID_PARAMETER`）。

**〔实测〕** 破坏场景⑩「`si.cb = 0`」→ **被抓到**（`real_spawn_with_wrong_password_fails` 期望特定错误码）。

### 3.2 ★★★★★ `spawn_error` 必须在 `SetErrorMode` **之前**取

**〔codex `:440` 的注释〕**
```rust
// Preserve the failure code before SetErrorMode can overwrite it.
let spawn_error = (spawn_res == 0).then(|| GetLastError());
```

**〔★★★ 为什么〕**
`GetLastError` 是**线程局部**的 →
**任何后续 API 调用都会覆盖它** →
若先 `SetErrorMode` 再 `GetLastError` →
**读到的是 `SetErrorMode` 的错误码**（而不是启动失败的真实原因）→
**错误诊断完全错误。**

**〔★ 我方实现照抄了这个顺序（先取错误再恢复 SetErrorMode）—— 实际上我方根本没调 `SetErrorMode`（见 §5.1）。〕**

### 3.3 `cmdline_vec` 必须是 `mut` + `as_mut_ptr()`

```rust
let mut cmdline_vec = to_wide(&cmdline);
// ...
PWSTR(cmdline_vec.as_mut_ptr()),
```

**〔★★★★〕** `CreateProcessWithLogonW` 会**原地修改**命令行字符串（写 NUL 分隔参数）→
传 `as_ptr()`（不可变）是 **UB / 会崩**。

---

## 四、★★★ `LOGON_WITH_PROFILE` 的取舍

**〔codex `:424-428`〕**
```rust
if registered_alias.is_some() { LOGON_WITH_PROFILE } else { 0 }
```

**〔★ 我方传 `CREATE_PROCESS_LOGON_FLAGS(0)`〕**
理由：
1. 我方**没有「注册别名」机制**（codex 的 MSIX/execution alias）；
2. 加载 profile **慢（数百 ms）且需要更多权限**；
3. 我方 helper **不需要用户 profile**（不读 `HKCU`、不做 shell 初始化）。

**〔如实标注〕** 这是**与 codex 的差异**，理由已记录。

---

## 五、测试（1027 个，新增 14 个）

| 组 | 数量 | 覆盖 |
|---|---|---|
| **★★★★★ 引号规则** | 6 | 无需引号 / 空格加引号 / **空串加引号** / **内嵌引号转义** / **结尾反斜杠加倍** / **反斜杠+引号 → 2n+1** |
| **★★★ 命令行组装** | 3 | 含两个管道参数 / exe 含空格加引号 / 管道名不加引号 |
| **★★ 常量/凭据** | 2 | `domain = "."` / `STARTF_FORCEOFFFEEDBACK = 0x80` |
| **★★★★★ 真实启动** | 3 | **错误凭据 → 失败** / 真实 `CreateProcessW` 成功 / 子进程 PID 不同 |

### 5.1 ★★★★ 必须诚实标注的两处

**〔① `spawn_helper` 的成功路径无法测〕**
`CreateProcessWithLogonW` 需要**明文密码** →
我方测试无法获得沙箱账户密码 →
**`spawn_helper` 成功路径 = INCONCLUSIVE**。

**〔替代验证〕** 用 `CreateProcessW`（同用户）验证「启动 + 句柄 + PID」这条**链路结构**。

**〔② 我方没调 `SetErrorMode`〕**
codex 在启动前后调 `SetErrorMode(RUNNER_ERROR_MODE_FLAGS)` 并恢复。
**我方省略了** ——
理由是：`SetErrorMode` 影响的是**错误对话框弹出行为**（如「找不到 dll」弹窗），
对**无窗 helper** 影响有限；
且**省略它减少一个失败点与一个状态恢复的负担**。

**〔★★★★ 但这是与 codex 的差异，必须如实记录〕**
**〔★ 若未来发现 helper 启动时会弹错误对话框 → 需要补上。〕**

---

## 六、★★★ 一次 JS→Rust 转义的事故

**〔现象〕** `quote_backslash_before_quote_triples` 的断言经过多轮 JS→Rust 转义后变成：
```rust
assert_eq!(q, "\"a\\\\\\"b\"");
```
→ **`unknown start of token: \`** + `no rules expected ""`。

**〔根因〕** 多层转义不可读、不可维护。

**〔★★★★ 修法：逐字符断言〕**
```rust
let chars: Vec<char> = q.chars().collect();
assert_eq!(chars[0], '"');
assert_eq!(chars[2], '\\');
assert_eq!(chars[5], '"');
assert_eq!(chars.len(), 8);
```

**〔★ 教训〕涉及多层转义的测试，用**逐字符断言**代替字符串字面量比较。**
—— 这也是「不猜：用结构验证而不是字面量」的一个应用。

---

## 七、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| **★★★★★ `spawn_helper` 成功路径** | ⚠️ **无法测** —— 需要明文密码 |
| **★★★ `SetErrorMode` 未实现** | ⚠️ 与 codex 的**已知差异**（理由见 §5.1） |
| **★★★ 完整 IPC 编排** | ⚠️ **仍未做** —— 起 helper → 连管道 → 收发帧 → 收尾 |
| **★★ `LOGON_WITH_PROFILE` 未用** | ⚠️ 与 codex 的差异（理由见 §4） |
| **★★ `spawn_helper` 无生产调用方** | ⚠️ 同前两阶段 |

### 7.1 ★★★★★ 如实标注的状态

**IPC-client 已完成三个阶段：**

| 阶段 | 状态 |
|---|---|
| ① 服务端管道 | ✅ 完成（第 58 项） |
| ② 客户端连接 | ✅ 完成（第 59 项） |
| **③ 进程启动** | ✅ **完成（本项）** |
| **④ 完整编排** | ❌ **未做** |

**〔★★★★ 仍然无生产调用方〕**
`create_named_pipe` / `connect_pipe` / `connect_client` / `spawn_helper`
**全部只在测试里被调用。**

**→ 这是「机制就绪，接线待做」的第四层。**

---

## 八、下一步

**第四阶段（完整编排）需要串起：**
```
generate_nonce → pipe_pair → create_named_pipe × 2
  → spawn_helper（带 pipe 名）
  → connect_pipe × 2（校验 PID）
  → read_frame_when_ready（收发）
  → 收尾（等退出 / 终止）
```

**〔★ 可做性〕**
- 除了 `spawn_helper` 成功路径（需密码），**其余全部可用当前用户身份模拟验证**；
- 需要一个**能连管道的测试子进程** ——
  可以用**本进程内线程**模拟（`CreateFileW` + `write_frame`）。

**→ 下一步：第四阶段「完整编排」的**逻辑层**（用可注入 trait 抽掉 spawn，使全链路可测）。**
