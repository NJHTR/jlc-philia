# G7 实现日志：提权检测 + 安装锁 + COM 初始化

**日期**：阶段二第 50 项
**来源缺口**：**G7**（U1 提权检测/安装锁/COM 初始化）
**源码依据**：
- `codex-rs/windows-sandbox-rs/src/setup.rs:507`（**`is_elevated`**）
- `:510-522`（`AllocateAndInitializeSid(&SECURITY_NT_AUTHORITY, 2, SECURITY_BUILTIN_DOMAIN_RID, DOMAIN_ALIAS_RID_ADMINS, ...)`）
- `:530-534`（`CheckTokenMembership`）
- `:535`（`FreeSid`）
- `setup_mutex.rs:44`（**`acquire_sandbox_setup_lock`**）
- `:45`（SDDL `D:P(A;;GA;;;SY)(A;;GA;;;BA)`）
- `:63`（`Global\CodexSandboxSetup`）
- `:76`（**`WAIT_ABANDONED` 也算成功**）
- `:80`（`WAIT_TIMEOUT` → 报错）
- `uninstall_windows.rs:23-26`（`ensure!(is_elevated())`）
- `:27`（`acquire_sandbox_setup_lock(5_000)`）
- `:31`（`CoInitializeEx(None, COINIT_MULTITHREADED)`）
- `:39`（`CoUninitialize()`）
- `firewall.rs:69-78`（**`RPC_E_CHANGED_MODE` 不算失败**）

---

## 一、★★★ 修的是什么

**U1 的 `prepare` / `finish` 都需要三个前置条件，之前全部缺失：**

| # | 前置条件 | 缺的后果 |
|---|---|---|
| **1** | **确认已提权** | 删账号/改网络会中途失败 → 半完成状态 |
| **2** | **持有安装锁** | 并发 setup/uninstall → 回滚逻辑互相破坏 |
| **3** | **COM 已初始化** | 防火墙规则走 COM API → 调不通 |

---

## 二、★★★★★ 三个功能的实现

### 2.1 `is_elevated`（照 `setup.rs:507`）

```rust
AllocateAndInitializeSid(&SECURITY_NT_AUTHORITY, 2,
    SECURITY_BUILTIN_DOMAIN_RID, DOMAIN_ALIAS_RID_ADMINS, ...)
→ CheckTokenMembership(HANDLE::default(), admins_sid, &mut is_member)
→ FreeSid(admins_sid)
```

**〔★★★ 为什么用「检查 Administrators 组成员」而不是别的〕**

| 判法 | 问题 |
|---|---|
| `IsUserAnAdmin()` | **MSDN 明确已废弃** |
| 读 `TokenElevation` | 需 `OpenProcessToken` + `GetTokenInformation`，繁琐 |
| **`CheckTokenMembership(Administrators)`** | **codex 的做法，语义最直接** |

**〔★★ `CheckTokenMembership` 比 `TokenElevation` 更合适〕**
`TokenElevation` 只看「这个 token 是提权的吗」；
`CheckTokenMembership` 看「**当前有效 token 是否属于 Administrators**」——
后者在 UAC 场景下更准确（提权后的 token 才属于 Administrators）。

**〔★★★★★ 本函数**不需要提权**（只是检查自己）→ 真实执行并断言。〕**

### 2.2 `acquire_sandbox_setup_lock`（照 `setup_mutex.rs:44`）

```rust
ConvertStringSecurityDescriptorToSecurityDescriptorW("D:P(A;;GA;;;SY)(A;;GA;;;BA)", 1, &mut descriptor, None)
→ CreateMutexW(&attributes, false, "Global\JlcSandboxSetup")
→ LocalFree(descriptor)
→ WaitForSingleObject(handle, timeout_ms)
```

**〔★★★ 三个关键设计〕**

**① SDDL 必须 `D:P` + 只授 SYSTEM/BA**
`Global\` mutex **所有用户/会话都能看到** →
若授 Everyone → **普通用户可以抢锁** → 阻塞安装。

**② 锁名必须是 `Global\` 前缀**
`Local\` 前缀只在**会话内**唯一 → 跨会话不互斥 → 并发安装。

**③ `WAIT_ABANDONED` 也算成功（照 codex `:76`）**

> **〔为什么〕上一个持有者崩溃了 → mutex 被内核标记为 abandoned →**
> **但锁本身是可用的（已归我方）。**
> **若把它当失败 → **一个崩溃的 setup 会永久阻塞所有后续安装**。**

**〔★ 锁名不用 codex 的 `CodexSandboxSetup`〕**
避免与 codex 互相阻塞。

### 2.3 `SandboxSetupLock` 的两个关键属性

```rust
#[must_use = "持有的锁必须在改完账号/网络之后才释放"]
pub struct SandboxSetupLock {
    handle: OwnedHandle,
    _thread_bound: PhantomData<*mut ()>,   // ← ★ 让本类型不是 Send
}
```

**〔★★★ 为什么必须 `PhantomData<*mut ()>`〕**

**Win32 mutex 属于**获取它的那个线程**。**

若把 guard 移到另一个线程再 `Drop` →
`ReleaseMutex` 会失败（`ERROR_NOT_OWNER`）→ **锁永久泄漏**。

**→ 用 `PhantomData<*mut ()>` 让它在编译期就不能跨线程。**

### 2.4 COM 初始化（照 `firewall.rs:69`）

```rust
let hr = CoInitializeEx(None, flags);
if hr.is_err() && hr != RPC_E_CHANGED_MODE {
    return Err(...);
}
let owns_reference = hr.is_ok() && hr.0 == 0;   // ★ 只有 S_OK
```

**〔★★★★★ `RPC_E_CHANGED_MODE` 为什么不算失败〕**
本线程**已经**以**另一个**套间初始化过 COM →
我方的这次调用没成功，但**COM 是可用的**（只是套间不同）。
若把它当失败 → **在已初始化的线程上做防火墙操作会无故失败**。

**〔★★ 为什么 `owns_reference` 只在 `S_OK`（值为 0）时为 true〕**

| `hr` | 含义 | 我方是否拥有引用 |
|---|---|---|
| `S_OK`（0） | 初始化成功 | **是** → Drop 时 `CoUninitialize` |
| `S_FALSE`（1） | 本线程已**同套间**初始化过 | **否**（引用计数未增加） |
| `RPC_E_CHANGED_MODE` | 已**异套间**初始化 | **否**（我方没成功） |

**→ 若在 `S_FALSE` 时也 `CoUninitialize` → 会减少别人的引用 → COM 提前卸载 → 崩溃。**

---

## 三、★★★★★ 一个测试设计缺陷的发现与修复（本轮最重要的收获）

### 3.1 现象（破坏验证场景⑧ 暴露）

**把 `Ok(is_member.as_bool())` 改成 `Ok(true)`（恒为已提权）→ 测试**没抓到**。**

**〔手工验证〕**
```text
破坏后：当前提权状态: Elevated —— 已以管理员权限运行
preconditions_fails_without_elevation ... ok   ← 测试自己跳过了
```

### 3.2 ★★★★★ 根因：自举悖论（bootstrap paradox）

**原测试：**
```rust
#[test]
fn preconditions_fails_without_elevation() {
    if is_elevated().unwrap_or(false) { return; }   // ← 用被测函数当跳过条件！
    let r = Preconditions::acquire(...);
    assert!(r.is_err());
}
```

**〔问题〕** 被测对象同时充当「被测目标」与「测试前提」 →
**破坏会让前提偏移** → 一旦 `is_elevated` 恒 true → 测试跳过 → **抓不到**。

### 3.3 ★★★ 修法：独立探针

```rust
/// ★★★ 独立判断「当前是否提权」—— 不复用被测函数。
fn probe_elevated_independently() -> bool {
    // 直接调 Win32（AllocateAndInitializeSid + CheckTokenMembership + FreeSid）
    // 不调用 is_elevated 的任何代码
}
```

**〔★★★★★ 实测验证修复有效〕**

| | 修复前 | 修复后 |
|---|---|---|
| 注入 ⑧ 破坏 | `preconditions_fails_without_elevation ... ok` | **`... FAILED`** ✅ |

**→ 独立探针让测试不再被破坏本身绕过。**

**〔★ 这是本项目第一个「测试自身设计缺陷」的发现。〕**
之前的破坏验证发现的都是**实现缺陷**或**覆盖不足**；
这次是**测试的自举依赖**。

---

## 四、测试（874 个，新增 15 个）

| 组 | 数量 | 覆盖 |
|---|---|---|
| **纯逻辑** | 6 | SDDL 是 D:P + 不含 Everyone / 锁名 Global 且非 codex / 三态解释不同 / 未提权说明含「管理员」/ Unknown 说「拒绝继续」/ LockStatus 三态 |
| **★★★★★ 真实系统调用** | 6 | **`is_elevated` 真实执行** / 三态一致 / 结果稳定 / **COM 真实初始化** / owns_reference 语义 / 套间可区分 |
| **★★★ 前置条件组合** | 3 | **未提权必须拒绝**（独立探针）/ 提权时成功（独立探针）/ 记录当前状态 |

**〔★ 当前环境实测：`NotElevated`〕**
→ `preconditions_fails_without_elevation` **实际走了真实拒绝分支**，不是跳过。

---

## 五、破坏验证（`break-test-g7.cjs`）

| # | 破坏 | 结果 |
|---|---|---|
| **①** | **SDDL 授 Everyone** | ✅ |
| **②** | **SDDL 去掉 D:P** | ✅ |
| **③** | **锁名去掉 `Global\`** | ✅ |
| **④** | `WAIT_ABANDONED` 当失败 | ✅ **不可观测**（无法构造崩溃场景） |
| **⑤** | **未提权仍继续** | ✅ |
| **⑥** | `RPC_E_CHANGED_MODE` 当失败 | ✅ **不可观测**（测试进程未被初始化） |
| **⑦** | `S_FALSE` 也算 `owns_reference` | ✅ **不可观测**（需同套间已初始化） |
| **⑧** | **`BOOL` 恒 true** | ✅ **修复自举悖论后抓到** |
| **⑨** | 不 `FreeSid` | ✅ **不可观测**（泄漏不改变行为） |
| **⑩** | 提权检测恒 false | ✅ **不可观测**（当前本就 NotElevated） |
| **⑪** | 只改注释 | ✅ 不误报 |

**5 个被抓 + 6 个不可观测**

---

## 六、★★★★★ 三次工程事故（全部修复）

### 6.1 事故 1：`...string` 把字符串拆成字符

**〔现象〕** `lines.splice(s, n, ...rep)` 里 `rep` 是 `.join('\n')` 的结果（**字符串**）→
`...string` 把字符串拆成**单个字符**插入 → Rust 源码被毁（`unknown start of token: ★`）。

**〔★ 这是本项目第二次同类事故〕**
（G3 那轮也犯过，当时的修法是「重写整个文件」）

**〔修法〕** 用**数组**而非 `.join()`。

### 6.2 ★★★ 事故 2：区块结束判断错误，删掉了正常内容

**〔现象〕**
```js
while (end < lines.length && lines[end].length <= 3) end++;
```
这个判断把**后续所有短行**都吞进去 → 删掉了 771..3057 之间的内容。

**〔★ 为什么会这样〕**
我试图「找单字符区块的结束」——
但结束条件是「遇到长行」→ 而中间有空行、短注释行 → **判断失效**。

**〔修法〕**
**不用「长度」判断区块范围，直接用已知的行号边界**，并**打印边界确认**。

### 6.3 ★★★ 事故 3：文件被破坏后发现无 git 备份

**〔现象〕** `sandbox_gate.rs` 是**新文件**（`??` 未跟踪）→ **git 里没有备份**。

**〔★ 这是一个真实的风险〕**
新文件在提交前被破坏 → **无恢复手段**。

**〔处置〕**
- 幸好损坏范围可控（8 行残留 + 一处重复定义），逐段修复成功
- **如实记录：本轮依赖了运气**

**〔★★ 改进建议（未实施）〕**
破坏验证脚本应该在改动**新文件**时额外备份到 `.loop/fusion/`（当前只备份到同名的 `.bt-backup-*`，但新文件仍需先 commit 才安全）。

**〔★★★ 实际做法〕**
本轮之后**立即提交**，避免未跟踪文件长期存在。

---

## 七、★★★ 一次核验脚本误判

**〔现象〕「临时探针已删除」= ❌（列出 38 个 `probe_*.rs`）**

**〔根因〕**
`sandbox/src/bin/` 里有 **37 个已提交的历史探针**（2026-11-29 ~ 12-01 创建）——
它们是**之前阶段的证据留档**（`git ls-files` 确认已跟踪）。
我的检查 `b.startsWith('probe_')` **把所有历史探针都算进来了**。

**〔修法〕** 只检查**本轮**创建的探针前缀
（`probe_user_query` / `probe_g3` / `probe_generic` / `probe_mapgeneric` / `probe_revoke`）。

**〔→ 「核验脚本报错先怀疑脚本本身」的又一次应用〕**

---

## 八、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| **★★★★ 锁的真实获取（提权时）** | ⚠️ **未验证**（当前环境未提权 → SDDL 拒绝 → 抓不到锁） |
| **★★★ `WAIT_ABANDONED` 的真实行为** | ⚠️ 未验证（无法构造崩溃的持有者） |
| **★★★ COM 在 STA/MTA 混合场景** | ⚠️ 未测（`RPC_E_CHANGED_MODE` 分支没被真实触发） |
| **★★ `S_FALSE` 的真实返回值** | ⚠️ 未测（需同线程已同套间初始化） |
| **★ 提权环境下的完整流程** | ⚠️ 未测（`Preconditions::acquire` 只在未提权分支真实执行过） |
| **★ `NERR` / 锁名的实际可见性** | ⚠️ 未测（`Global\` mutex 需实际观察） |

### 8.1 ★★★ 一个必须强调的状态

**当前环境：`NotElevated`。**

**〔这意味着〕**
- ✅ `is_elevated()` **真实执行并正确返回 false**
- ✅ `preconditions_fails_without_elevation` **真实走了拒绝分支**
- ❌ **锁的真实获取未执行**（SDDL 拒绝了未提权进程）
- ❌ **COM 在提权上下文的行为未验证**

**→ G7 的「拒绝路径」验证充分，「允许路径」未验证。**

**〔★ 这是诚实的状态：我们对「未提权时是否正确拒绝」有完整证据；对「提权时是否正确工作」只有代码对照，无实测。〕**

---

## 九、下一步

**剩余缺口（4 个）：**
| # | 缺口 | 优先级 |
|---|---|---|
| G5 | H1 提权场景 ACL | 中 |
| G4 | S1 helper 签名校验 | 低 |
| G8 | S4 `COMPUTERNAME` 脱敏 | 低 |
| G9 | S4 错误码 24 vs 22 | 低 |
| G10 | H3 `wait_for_complete_frame` | 低 |

**~~G7~~ 本项已修复。**
