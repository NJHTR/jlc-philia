# S1 系统调用层实现日志：提权 helper 启动

**日期**：阶段二第 20 项（补齐 S1 的系统调用层 —— **最后一项系统调用层**）
**设计文档**：`.loop/fusion/design/S1.md`
**源码依据**：`codex-rs/windows-sandbox-rs/src/setup.rs`
- `:860`（`quote_arg` —— Windows 命令行引号转义）
- `:1028`（`ShellExecuteExW` 调用）
- `:1035`（`SHELLEXECUTEINFOW` 字段）
- `:1045`（`ShellExecuteExW` + 错误判定）
- `:1055`（`ERROR_CANCELLED` → 专门错误码）

---

## 一、★★★★★ 本模块最关键的约束：测试绝不能真的启动

### 1.1 实测依据（`probe_shellexecute`，此前已跑）

| 实测 | 值 |
|---|---|
| `ShellExecuteExW(verb="runas")` | **`consent.exe` 出现** → UAC 弹窗 |
| 对调用线程的影响 | **阻塞 90 秒以上** |
| 用户取消 | **`ERROR_CANCELLED = 1223`** |

### 1.2 由此产生的测试策略

> **本模块的测试全部只验证「参数构造」与「判定逻辑」，不调用 `ShellExecuteExW`。**
> **→ 真实启动路径标记为 INCONCLUSIVE。**

### 1.3 ★★ 与 A8/I5 的关键区别

| 模块 | 能否安全真实执行一部分 |
|---|---|
| A8 | ✅ 能（读 DACL、内存 DACL 构造） |
| I5 | ✅ 能（读文件属性、只读注册表探测、改自建目录属性） |
| **S1** | ❌ **不能** —— 任何真实启动都会弹 UAC |

**→ 本模块的验证强度**明显低于** A8/I5，必须如实标注。**

---

## 二、★★★ 逐行对照的七个关键点

```rust
sei.cbSize = size_of::<SHELLEXECUTEINFOW>();
sei.fMask = SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC;
sei.lpVerb = "runas";
sei.lpFile = helper_path;
sei.lpParameters = quote_arg(payload);
sei.nShow = 0;   // SW_HIDE
if ShellExecuteExW(&mut sei) == 0 || sei.hProcess.is_null() {
    let last_error = GetLastError();
    let code = if last_error == ERROR_CANCELLED { Canceled } else { LaunchFailed };
    return Err(...);
}
WaitForSingleObject(sei.hProcess, INFINITE);
GetExitCodeProcess(sei.hProcess, &mut code);
CloseHandle(sei.hProcess);
```

| # | 字段 | 为什么 |
|---|---|---|
| 1 | `verb = "runas"` | **请求提权** |
| 2 | `NOCLOSEPROCESS` | 拿 `hProcess` 以便等退出码 |
| 3 | **`NOASYNC`** | **同步激活**（codex 注释：在没有消息循环的线程上必需） |
| 4 | `nShow = 0` | `SW_HIDE` —— 隐藏 helper 窗口 |
| 5 | `hProcess.is_null()` 也判失败 | 双条件（`ok==0` 或空句柄） |
| 6 | **`ERROR_CANCELLED` 单独分类** | 用户主动行为 ≠ 失败 |
| 7 | `WaitForSingleObject(INFINITE)` | 等 helper 退出 |

### 2.1 ★★★ `NOASYNC` 的源码注释（重要证据）

> "Sandbox setup runs on a Tokio worker without a Windows message loop.
> ShellExecuteEx requires synchronous activation on such threads."

**→ 这不是可选的优化，是**必需**的（否则在无消息循环的线程上行为异常）。**

---

## 三、★★★ `quote_arg`：Windows 命令行引号转义（照 codex 逐行）

```rust
let needs_quotes = arg.is_empty() || arg.chars().any(|c| matches!(c, ' ' | '\t' | '\n' | '\r' | '"'));
if !needs_quotes { return arg.to_string(); }

let mut out = String::from("\"");
let mut backslashes = 0;
for ch in arg.chars() {
    match ch {
        '\\' => backslashes += 1,
        '"' => { out.push_str(&"\\".repeat(backslashes * 2 + 1)); out.push('"'); backslashes = 0; }
        other => { if backslashes > 0 { out.push_str(&"\\".repeat(backslashes)); backslashes = 0; } out.push(other); }
    }
}
if backslashes > 0 { out.push_str(&"\\".repeat(backslashes * 2)); }
out.push('"');
```

### 3.1 三条规则

| 情形 | 输出 |
|---|---|
| `n` 个反斜杠 + **引号** | `2n+1` 个反斜杠 + 引号 |
| `n` 个反斜杠 + **普通字符** | `n` 个反斜杠原样 |
| **结尾** `n` 个反斜杠 | **`2n`** 个 |

### 3.2 ★★★ 为什么结尾要 `2n`

若只输出 `n` 个，紧随的收尾引号 `"` 会被解析器当成「被转义的引号」→
**参数不结束** → 命令行解析错乱。

**有测试 `quote_arg_trailing_backslashes_double` + 破坏场景⑦。**

### 3.3 本模块的实际用途

payload 是 base64（不含特殊字符）→ **原样返回**。
但**通用转义必须正确** —— 将来若参数含路径（可能含空格）就会用到。

**有测试 `quote_arg_roundtrip_base64_payload` 断言 base64 原样返回。**

---

## 四、★★★ 用户取消必须与失败区分

```rust
pub fn is_user_cancelled(last_error: u32) -> bool {
    last_error == ERROR_CANCELLED
}
```

**〔为什么这是最重要的语义区分〕**

| 情形 | 正确处置 |
|---|---|
| **用户取消 UAC**（1223） | 提示「你取消了」——**不是安装失败** |
| 其它失败 | 安装失败，需要排查 |

**若混为一谈** → 用户看到「安装失败」而不知道是自己取消了 → 反复重试 → 困惑。

**有测试 `judge_treats_cancelled_as_user_action_not_failure`
（断言 `is_user_action()` 为 true 且 `explain()` 含「取消」）+ 破坏场景⑤。**

---

## 五、★★★ `LaunchSpec`：参数构造与自检

```rust
pub struct LaunchSpec {
    pub verb: String,
    pub file: String,
    pub parameters: String,
    pub show: i32,
    pub mask_flags: u32,
}
```

**〔为什么单独抽出这个结构〕**
`SHELLEXECUTEINFOW` 含裸指针，无法安全地在测试里构造/比较。
→ 把「要传什么」抽成纯数据，**可完整测试**；
真正转成 `SHELLEXECUTEINFOW` 只在真实启动时做一次。

### 5.1 `validate()` 的四项自检

| 检查 | 失败后果 |
|---|---|
| `verb == "runas"` | **不提权** → helper 无管理员权限 |
| 含 `NOCLOSEPROCESS` | 拿不到 `hProcess` → **无法等待/取退出码** |
| 含 `NOASYNC` | 无消息循环线程上**可能挂起** |
| `show == 0` | helper 窗口可见（用户困惑） |

**〔为什么在真实启动前再校验一次〕**
`LaunchSpec` 可被外部构造（字段是 `pub`）→ 防御性检查。

---

## 六、测试（26 个）

| 组 | 数量 | 覆盖 |
|---|---|---|
| **`quote_arg`** | 10 | 无特殊字符原样 / 空参数 `""` / 空格 / 制表符换行 / 引号转义 / **反斜杠+引号 `2n+1`** / **结尾反斜杠 `2n`** / 单结尾反斜杠 / 反斜杠+普通字符原样 / **base64 原样** |
| **`LaunchSpec`** | 9 | runas / **两个必需标志** / SW_HIDE / 引号 payload / validate 通过 / **拒错 verb** / **拒缺 NOASYNC** / **拒缺 NOCLOSEPROCESS** / 拒空路径 / 拒可见窗口 |
| 用户取消 | 1 | **1223 → true**；0/5/2 → false |
| 判定组合 | 4 | 取消是用户行为 / 成功 / helper 失败 / 启动失败 |
| ★ 声明式 | 1 | **不真实启动**（编译期签名检查） |

---

## 七、破坏验证（`break-test-s1sys.cjs`）

**9 场景全部断言失败 + 无害改动通过 + 文件完整性通过（首次即全绿）**

| # | 破坏 | 抓到者 |
|---|---|---|
| **①** | **verb 改成 `open`（不提权）** | 5 个测试 |
| **②** | **fMask 去掉 `NOCLOSEPROCESS`** | 3 个测试 |
| **③** | **fMask 去掉 `NOASYNC`** | 3 个测试 |
| ④ | `show` 改成 1 | 2 个测试 |
| **⑤** | **用户取消不再区分** | `user_cancelled_is_1223` |
| **⑥** | **`quote_arg` 不做转义** | 9 个测试 |
| ⑦ | 结尾反斜杠不翻倍 | 2 个测试 |
| ⑧ | 空参数不引号包裹 | 1 个测试 |
| ⑨ | `validate` 不检查 verb | 1 个测试 |
| ⑩ | 只改注释 | ✅ 不误报 |

**〔★★ 本项是「首次即全绿」—— 因为逻辑全部是纯函数，无系统调用参与〕**

**〔★ 中断安全 + 预热〕** 已按 A8/I5 的教训加上 checkpoint 与预热编译。

---

## 八、构建产物检查

```text
[1] build --release    exit 0
[2] jlc-sandbox.exe (226 KB)
[3] --recon: exit=0, 612 字节
[4] lib 单测 448 passed
    no_reparse 集成 6 passed
    acl_mutex 集成 5 passed
[5] 系统完整性
    TEMP 含继承标记 (I): ✅
    ★ 无残留 UAC 弹窗进程（consent.exe）: ✅
```

**〔第 5 项的第 2 条是本项新增〕**
因为本模块涉及 UAC → 每次产物检查都确认没有残留的 `consent.exe`。

---

## 九、★★★★★ 遗留（INCONCLUSIVE）—— 本项最重要的一节

### 9.1 ★★★ `launch_helper_elevated` **本会话从未执行过**

```rust
pub unsafe fn launch_helper_elevated(spec: &LaunchSpec) -> LaunchResult
```

**该函数的真实路径从未运行** —— 因为会弹出 UAC 并阻塞。

### 9.2 验证强度对比（诚实记录）

| 方面 | 强度 |
|---|---|
| 逐行对照 codex 源码 | ✅ 完整（7 个关键点） |
| 参数构造（`LaunchSpec`） | ✅ 9 个测试 |
| 引号转义（`quote_arg`） | ✅ 10 个测试 + 破坏验证 |
| 判定逻辑（`judge_launch` / `is_user_cancelled`） | ✅ 5 个测试 + 破坏验证 |
| **`SHELLEXECUTEINFOW` 字段填充** | ⚠️ **未验证** |
| **`ShellExecuteExW` 真实调用** | ⚠️ **从未执行** |
| **UAC 弹窗实际行为** | ⚠️ 只测过「会阻塞」，未测「用户点击后」 |
| **helper 实际启动/退出码/错误报告** | ⚠️ **完全未验证** |

### 9.3 ★★ 一个具体的未验证风险

**`sei.lpVerb` / `lpFile` / `lpParameters` 的类型**

我第一版把 `lpVerb` 写成 `PWSTR`，编译报错 → 改为 `PCWSTR`。
**→ 编译期发现了，但运行期语义未验证**（例如字符串生命周期是否足够长）。

**〔代码层面的保障〕**
`verb_w` / `file_w` / `params_w` 都是函数内的 `Vec<u16>`，
在 `ShellExecuteExW` 调用期间**保持存活**（未被 drop）。
→ 生命周期正确。

**但这是静态分析，不是实测。**

### 9.4 ★★★ 必须做的验证（需要人工配合）

**要真正验证本模块，需要一次受控的人工测试：**

```text
1. 构建 jlc-windows-sandbox-setup.exe 放在 jlc-sandbox.exe 同目录
2. 触发安装流程
3. 人工点击 UAC 的「是」
4. 观察：helper 是否启动、是否以管理员运行、退出码是否正确
5. 再触发一次，人工点击「否」→ 观察是否报「用户取消」而非「失败」
6. 确认没有残留 consent.exe
```

**→ 这需要用户在真实环境里操作，无法自动化。**

---

## 十、★★★ 系统调用层完成总结

```text
A8-sys  ✅  30 个测试（含内存 DACL 精确验证 + 5 个访问模式测试）
I5-sys  ✅  15 个测试（文件属性可真实测试 + 注册表只读可测）
S1-sys  ✅  26 个测试（纯参数/判定逻辑，无系统调用）
```

**★ 三项的验证强度差异（诚实对比）：**

| 项 | 能真实执行的系统调用 | 验证强度 |
|---|---|---|
| **A8** | 读 DACL（不需提权）、内存 DACL 构造 | **中高** |
| **I5** | 文件属性读写（自建目录）、只读注册表 | **中** |
| **S1** | **无** | **低**（仅参数/逻辑） |

**→ 不能声称三者「同等可用」。**

### 10.1 ★★★ 一个必须写进最终报告的结论

**本项目的系统调用层已经「实现」，但「已验证」的程度参差不齐：**

| 层次 | 状态 |
|---|---|
| 逻辑层（状态机 / 判定 / 转义） | ✅ **充分验证**（448 个测试 + 破坏验证） |
| 只读系统调用（读 DACL / 读属性 / 读注册表） | ✅ **真实执行过** |
| **写系统调用（改 DACL / 改属性 / 写注册表 / 提权启动）** | ⚠️ **绝大多数未真实执行** |

**→ 要在真实环境落地，必须做一次「端到端 + 人工配合」的验证。**

---

## 十一、下一步

**系统调用层三项全部实现完毕。剩余 11 项能力未实现：**
`I3, S2, S4, W1, H1, H2, H3, I6, U1, W2, W3`

**第 2 层开始**（原计划）：
`I3`（LogonUser）→ `S2` → `S4` → `W1`（WFP）

**但先建议做一件事**：把「系统调用层的未验证风险」写进融合设计文档的最终报告章节，
因为那是这个项目**最重要的诚实标注**。
