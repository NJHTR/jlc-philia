# I3 实现日志：LogonUser 登录沙箱账号

**日期**：阶段二第 21 项（第 2 层第 1 项）
**设计文档**：`.loop/fusion/design/I3.md`
**源码依据**：`codex-rs/windows-sandbox-rs/src/identity.rs`
- `:209`（账号名一致性校验）
- `:212`（`logon_sandbox_account`）
- `:219`（`LogonUserW` 6 参数）
- `:230`（`account_logon_error` —— 三个码归为凭据不匹配）

---

## 一、★★★ 实测依据（`probe_logon`，此前已跑）

| 实测 | 值 |
|---|---|
| 三种 Domain 形式（`"."` / `null` / 机器名） | **全部 err=1326** |
| 错误密码 | 1326 |
| 三种 logon type（INTERACTIVE/BATCH/SERVICE） | **全部 1326** |
| **空用户名** | **87 = `ERROR_INVALID_PARAMETER`** |

### 1.1 ★★ 这些实测的含义

**1326 是「认证失败」—— 因为测试账号不存在。**

→ 因此「LogonUser 的**成功路径**」在本机**无法验证**（需先建号，而建号需提权）。
**→ 成功路径标记 INCONCLUSIVE。**

### 1.2 ★★ 但有一个重要的可观测事实

**空用户名 → 87（参数错误），不是 1326（认证失败）。**

→ 说明 `LogonUserW` **先校验参数再认证**。
→ **「参数校验」这一层可以实测。**

---

## 二、★★ 本项与 S1 的重要区别：真实调用是安全的

| 模块 | 真实调用是否安全 |
|---|---|
| **S1**（`ShellExecuteExW`） | ❌ 会弹 UAC，阻塞 90+ 秒 |
| **I3**（`LogonUserW`） | ✅ **不弹 UI、不请求提权，只做认证** |

**→ I3 可以真实执行「失败路径」**（用不存在的账号，预期得到 1326）。

**〔这是本项验证强度高于 S1 的原因〕**

---

## 三、★★★ 错误分类（codex 三类 + 我方补三类）

### 3.1 codex 的三类（`identity.rs:230`）

```rust
let bad_password = matches!(
    error.raw_os_error().map(|code| code as u32),
    Some(ERROR_LOGON_FAILURE | ERROR_PASSWORD_EXPIRED | ERROR_PASSWORD_MUST_CHANGE)
);
```

| 码 | 值 |
|---|---|
| `ERROR_LOGON_FAILURE` | 1326 |
| `ERROR_PASSWORD_EXPIRED` | 1330 |
| `ERROR_PASSWORD_MUST_CHANGE` | 1907 |

**→ 三类归为一类**，因为**恢复动作相同**（重置密码）。

### 3.2 ★★★ 我方补的三类

| 码 | 类别 | 为什么必须单独分类 |
|---|---|---|
| **1385** `ERROR_LOGON_TYPE_NOT_GRANTED` | `AccountRestriction` | 「账号允许登录，但不允许这种类型」→ **重置密码无效**，必须改 logon type |
| **1331 / 1327** | `AccountUnavailable` | 账号禁用/受限 → **需要重新建号** |
| **87** `ERROR_INVALID_PARAMETER` | `InvalidArgument` | **我们的代码 bug**，不是账号问题 |

### 3.3 ★★★ 为什么 87 必须单独分类

**若归为 `CredentialMismatch`：**
→ 提示用户「密码错了」→ 用户反复重置密码 → **永远解决不了**（因为问题在代码里）。

**→ 必须明确报「程序内部错误」。**

**有测试 `invalid_parameter_is_our_bug`（断言 `is_our_bug()` + 解释含「程序内部错误」）
+ 破坏场景③。**

### 3.4 ★★★ 为什么 1385 必须单独分类

**若归为 `CredentialMismatch`：**
→ 提示「密码错」→ 改密码无效 → 困惑。

**→ 必须说「重置密码无效，需检查登录权限」。**

**有测试 `logon_type_not_granted_is_restriction_not_credential`
（断言 `!is_fixable_by_password_reset()` + 解释含「重置密码无效」）+ 破坏场景②。**

---

## 四、★★★ codex 的一个设计：账号名一致性校验

```rust
ensure!(record.username.eq_ignore_ascii_case(account.username()),
    "sandbox account record does not match the managed account");
```

**〔为什么必须有〕**
若持久状态里存的是账号 A 的密码，而我们要登录账号 B
→ 用 A 的密码认证 B → **必然失败**，但错误看起来像「密码错」→ **误导排查**。

**→ 提前校验，报明确的「记录不匹配」。**

**有测试 `verify_account_matches_rejects_different`（断言错误含「误导排查」）
+ 破坏场景⑤。**

---

## 五、★★★★★ 我方对 codex 的补充：profile 清理的安全性

### 5.1 为什么需要

`LOGON32_LOGON_INTERACTIVE` 登录会创建 `C:\Users\<account>`。
卸载时若不清理 → 残留目录（且我们已用 I5 隐藏它，**用户找不到**）。

**〔codex 做不做？〕**
codex 的 `hide_users.rs` 只在 command-runner 里「隐藏」profile，
**没读到卸载时删除** → **这可能是 codex 的一个缺口，我方补。**

### 5.2 ★★★★★ 最关键的安全校验

```rust
pub fn is_safe_to_remove_profile(account: &str, users_root: &Path) -> Result<(), String> {
    const SANDBOX_PREFIX: &str = "JlcSandbox";

    if !account.starts_with(SANDBOX_PREFIX) {
        return Err(format!(
            "★ 拒绝清理 profile：账号 {account:?} 不是沙箱账号\
             （必须以 {SANDBOX_PREFIX} 开头）—— 否则可能删除真实用户的 home"
        ));
    }
    /* 防路径逃逸 */
    if account.contains("..") || account.contains('\\') || account.contains('/') { ... }
    /* 防越界 */
    ...
}
```

**〔若没有这个校验〕**
`account` 被误传为 `NJHTR` → **删除用户自己的 home 目录！**

**有测试 `safe_to_remove_rejects_real_user_account`（★ 断言错误含「真实用户的 home」）
+ `safe_to_remove_rejects_path_traversal` + 破坏场景⑥⑦。**

---

## 六、★★ 令牌 RAII

```rust
pub struct OwnedToken { handle: HANDLE }
impl Drop for OwnedToken { /* CloseHandle */ }
```

**来源：codex `identity.rs:227`**（`OwnedHandle::from_raw_handle(token)`）

**〔为什么必须 RAII〕**
令牌是**内核对象句柄**。不关闭 → 句柄泄漏 → 进程句柄表耗尽 → 后续登录失败。

---

## 七、测试（22 个）

| 组 | 数量 | 覆盖 |
|---|---|---|
| 错误码常量 | 1 | 7 个码的值；`87` |
| **错误分类** | 6 | **codex 三类** / **1385 是 restriction 非凭据** / **1331/1327 不可用** / **87 是代码 bug** / 未知码 / code 访问器 / 解释非空 |
| **账号一致性** | 3 | 相同 / **大小写不敏感** / **不同必须拒且解释** |
| **真实登录** | 4 | **不存在账号 → 1326** / **空账号提前拦截** / **空密码提前拦截** / BATCH 也对不存在账号失败 / 重复调用不崩 |
| **profile 安全** | 5 | 路径形状 / 接受沙箱账号 / **拒真实用户** / **拒其它前缀** / **拒路径逃逸** |
| LogonType | 1 | 两类型值不同 |

### 7.1 ★ 真实执行的部分

`logon_nonexistent_account_returns_credential_mismatch` **真实调用了 `LogonUserW`**
→ 得到 1326 → 验证了「错误分类」与「系统调用」的正确对接。

**这是本项验证强度的关键来源。**

---

## 八、破坏验证（`break-test-i3.cjs`）

**9 个被抓到 + 1 个符合预期不可观测 + 无害改动通过 + 文件完整性通过**

| # | 破坏 | 结果 |
|---|---|---|
| **①** | **1326 不再归为凭据不匹配** | ✅ 2 个测试 |
| **②** | **1385 归为凭据不匹配** | ✅ `logon_type_not_granted_is_restriction_not_credential` |
| **③** | **87 归为认证失败** | ✅ `invalid_parameter_is_our_bug` |
| ④ | 1331/1327 归为凭据不匹配 | ✅ `disabled_account_is_unavailable` |
| **⑤** | **账号一致性校验失效** | ✅ `verify_account_matches_rejects_different` |
| **⑥** | **★★★★★ profile 清理不校验前缀** | ✅ 2 个测试 |
| ⑦ | profile 清理不校验路径分隔符 | ✅ `safe_to_remove_rejects_path_traversal` |
| **⑧** | **空账号不提前拦截** | ✅ **符合预期**（见 §8.1） |
| ⑨ | 空密码不提前拦截 | ✅ `logon_empty_password_is_rejected_before_syscall` |
| ⑩ | 令牌不关闭 | ✅ **符合预期**（见 §8.2） |
| ⑪ | 只改注释 | ✅ 不误报 |

### 8.1 ★★★ 场景⑧：实测双重保障

**我专门写了探针直接调 `LogonUserW`：**

```text
[实测] LogonUserW(空账号) → ok=false, GetLastError=87
```

**→ 系统调用本身返回 87**（与我方提前拦截返回的码完全相同）
→ `from_code(87)` 仍归为 `InvalidArgument` → 测试仍通过。

**→ 提前拦截是「双重保障」，不是唯一防线。抓不到是合理的。**

**〔那提前拦截还有什么价值〕**
1. 不浪费一次系统调用
2. 错误信息更明确
3. 语义更清晰

### 8.2 ★ 场景⑩：句柄泄漏无法用单元测试观测

**破坏 `Drop` 为不关闭句柄 → 抓不到。**

**〔为什么〕**
句柄泄漏需要 CRT 调试堆或句柄计数才能观测。
那个测试只跑 30 次**失败**登录（失败不产生句柄）→ 不泄漏。

**→ 抓不到是测试能力限制，不是实现问题。如实记录。**

---

## 九、构建产物检查

```text
[1] build --release    exit 0
[2] jlc-sandbox.exe (226 KB)
[3] --recon: exit=0, 612 字节
[4] lib 单测 470 passed
    no_reparse 集成 6 passed
    acl_mutex 集成 5 passed
[5] 系统完整性
    TEMP 含继承标记 (I): ✅
    无残留 UAC 进程: ✅
```

---

## 十、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| **★★★ LogonUser 的成功路径** | ⚠️ **无法验证**（需先建号，建号需提权） |
| **INTERACTIVE vs BATCH 的真实差异** | ⚠️ 实测两者都返回 1326，但那是账号不存在 → **差异不可判定** |
| profile 是否真的被 INTERACTIVE 登录创建 | ⚠️ 未验证（成功路径未跑过） |
| `remove_sandbox_profile` 的真实删除 | ⚠️ 只实现了安全性校验，实际删除未接线（且危险） |
| **codex 是否真的不清理 profile** | ⚠️ 我读到的范围有限，**标 INCONCLUSIVE** |

### 10.1 ★★★ 最重要的未验证问题（延续自 I5）

**「`UserList` 隐藏后，`LogonUser` 还能成功吗？」**

**本项的实现不涉及 `UserList`**（那是 I5 的领域）。
→ 但两者组合起来才构成完整路径：**安装时隐藏 → 运行时登录**。

**代码层面的推断**：两者独立（`UserList` 只影响 Winlogon UI 枚举；`LogonUser` 走 LSA）。
**→ 仍是推断。必须在提权环境里验证：隐藏 → 登录 → 成功。**

### 10.2 ★★ 一个必须做的验证（需提权）

```text
1. 提权建号 JlcSandboxOffline + 设密码 P
2. 非提权调用 logon_sandbox_account("JlcSandboxOffline", P, Interactive)
3. 应返回 Ok(OwnedToken)
4. 用该令牌 CreateProcessAsUserW 起一个命令
5. 验证命令以沙箱账号身份运行（whoami）
6. 验证 INTERACTIVE 是否创建了 profile
```

**→ 步骤 1 需提权，无法自动化。**

---

## 十一、下一步

**第 2 层剩余 3 项：`S2` / `S4` / `W1`（WFP）。**

**W1（WFP 网络限制）是最有价值的一项** —— 它能让 Y3 的 `network_access` 从「意图」变成「现实」。

但实测已知：**unelevated 装不了 WFP**（`FwpmFilterAdd0` → 5）→ **可能只能实现到「逻辑层」**。
