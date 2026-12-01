# I1 实现日志：建沙箱账号与组

**日期**：阶段二第 6 项（第一个提权项）
**设计文档**：`.loop/fusion/design/I1.md`
**源码依据**：
- codex `winutil.rs:226` `ensure_sandbox_users_group`（26 行）
- codex `setup_provisioning/sandbox_users.rs:112` `ensure_local_user`
- codex `setup_provisioning/sandbox_users.rs:275` `random_password`（25 行）

---

## 一、★★★ 设计决策：把系统调用与纯逻辑分离

**建账号会真正修改系统（需要提权）。**

本项分两层：

| 层 | 文件 | 内容 | 是否接触系统 |
|---|---|---|---|
| **纯逻辑** | `src/accounts.rs`（~790 行） | 密码生成、标志位计算、错误码判定、幂等语义 | ❌ 完全 mock 可测 |
| **Win32 适配** | `src/accounts_win.rs`（~360 行） | `NetUserAdd` / `NetLocalGroupAdd` 等 6 个调用 | ✅ 但**未被任何测试执行** |

**〔为什么这样分〕**
- 29 个测试覆盖全部逻辑（含幂等、容错、标志位、密码算法）
- **提权调用未被触发** —— 本会话从未建过任何账号
- 实际建账号由调用方在提权上下文中触发（需用户明确授权安装）

**〔诚实标注〕**
`accounts_win.rs` 的 `net_user_add` / `net_local_group_add` / `net_local_group_set_password`
**从未被执行过**。它们的正确性依据是：
- 逐行对照 codex 源码
- Win32 API 签名的编译期检查
- **但运行时行为未验证** → 列入 INCONCLUSIVE

---

## 二、codex 源码的四个关键设计（逐行对照）

### 2.1 ★★ 接受三个成功码（`winutil.rs:226-251`）

```rust
const ERROR_ALIAS_EXISTS: u32 = 1379;
const NERR_GROUP_EXISTS: u32 = 2223;

if status != NERR_Success && status != ERROR_ALIAS_EXISTS && status != NERR_GROUP_EXISTS {
    return Err(...);
}
resolve_sid(SANDBOX_USERS_GROUP)
```

**→ 建组是幂等的：组已存在算成功。**
**→ 建完立刻 `resolve_sid`**，返回 SID（不是只返回"成功"）—— 调用方需要 SID 授 ACE。

### 2.2 ★★★ `NetUserAdd` 失败 → **只**重置密码（`sandbox_users.rs:140-152`）

```rust
// Reset only the password, preserving account flags owned by enterprise policy.
// A separate flag update could fail after the reset but before credentials are saved.
let pw_info = USER_INFO_1003 { usri1003_password: ... };
NetUserSetInfo(null, name, 1003, ...)
```

**两条理由（源码注释）：**
1. **保留企业策略拥有的账号 flags** —— 若我们重设 flags 会覆盖策略
2. **避免中间态** —— 若分两步（先改密码、后改 flags），第一步成功后第二步失败 → 凭据不一致

**〔我方如何保证"不重设 flags"〕**
`SysApi` trait **没有** `set_flags` 方法 —— 实现层物理上不可能调用它。
有测试 `user_add_failure_does_not_reset_flags` 断言调用序列里没有这类调用。

### 2.3 ★★ 标志位：`UF_SCRIPT | UF_DONT_EXPIRE_PASSWD | new_user_flags`

```rust
usri1_flags: UF_SCRIPT | UF_DONT_EXPIRE_PASSWD | new_user_flags
```

**〔`UF_DONT_EXPIRE_PASSWD` 为什么必须〕**
沙箱密码是我们生成的随机串，存在 DPAPI 下。
若密码过期 → 下次 `LogonUser` 失败，且我们**无法预知"该改密码了"**。
→ 永不过期是唯一可维护的选择。

**实测计算**：`0x0001 | 0x10000 | 0x0200 = 0x10201`
（UF_SCRIPT | UF_DONT_EXPIRE_PASSWD | UF_NORMAL_ACCOUNT）

### 2.4 ★★★ 密码生成：四类优先 + shuffle（`sandbox_users.rs:275-295`）

```rust
const CLASSES: [&[u8]; 4] = [大写, 小写, 数字, 符号];
let mut password = [0u8; 24];
for (slot, class) in password.iter_mut().zip(CLASSES) {
    *slot = class[rng.gen_range(0..class.len())];   // 四类各取一个
}
let alphabet = CLASSES.concat();
for slot in &mut password[CLASSES.len()..] {
    *slot = alphabet[rng.gen_range(0..alphabet.len())];  // 其余随机
}
password.shuffle(&mut rng);   // ★ 打乱
```

**源码注释：**
> "NetUserSetInfo enforces the machine's password policy.
> A random string drawn from the combined alphabet alone
> **can still omit required character classes.**"

**〔实测印证（`probe_account`，此前已跑过）〕**
| 方法 | 样本 | 结果 |
|---|---|---|
| 四类优先 | 100 | **100/100 四类齐全** |
| 纯随机（合并字母表） | 1000 | **32 个缺数字（3.2%）** |

**→ 3.2% 的失败率对"每次安装都可能失败"不可接受 → 四类优先是经验必需。**

**〔shuffle 的作用〕**
不打乱 → 前 4 位固定是「大写、小写、数字、符号」→ 攻击者知道字符类 → 搜索空间缩小。

---

## 三、★★★ 我方相对 codex 的改进

| # | codex | 我方 | 理由 |
|---|---|---|---|
| 1 | 直接用裸指针 Win32 | **`SysApi` trait 抽象** | 纯逻辑可完整测试，系统调用可 mock |
| 2 | `random_password()` 内部用 `OsRng` | **`PasswordRng` trait 注入** | 可确定性复现、可测边界 |
| 3 | 生成后不校验 | **`generate_verified_password` 生成后校验四类齐全** | fail-fast，不静默用弱密码 |
| 4 | `resolve_sid` 有 5 个知名名 | 照抄 + **加测试验证字节数与子授权数关系** | 见 §五的实测纠正 |
| 5 | 组名写死 `CodexSandboxUsers` | `JlcSandboxUsers` + 说明文字含"safe to remove with uninstall" | 防用户误删时困惑 |

---

## 四、测试（35 个 = 29 + 6）

### 4.1 纯逻辑（`accounts.rs` 29 个）

| 组 | 数量 | 覆盖 |
|---|---|---|
| 标志位 | 3 | 含 SCRIPT/NO_EXPIRE、保留追加、**不含 DISABLE** |
| 密码生成 | 9 | 长度（**字面值 24**）、四类齐全 ×100 种子、全 ASCII、跨种子不同、同种子可复现、**shuffle 生效**、退化 RNG |
| 组创建 | 5 | 三个成功码、ACCESS_DENIED 带提示、其它码报错、SID 失败上报 |
| 账号创建 | 6 | 新建成功加组、失败回退改密码、**不重设 flags**、双失败报两码、flags 值 0x10201、Users 查不到不阻断 |
| 幂等 | 2 | 加组失败不阻断、重复加成员不报错 |
| 常量 | 1 | `SID_USERS` 正确 |

### 4.2 Win32 适配的非提权部分（`accounts_win.rs` 6 个）

| 测试 | 覆盖 |
|---|---|
| `well_known_table_covers_five_names` | 5 个知名名映射 |
| `users_sid_via_well_known_matches_sid_string` | 两条 SID 路径一致 |
| `resolve_sid_uses_well_known_fast_path` | 快速路径不接触系统 |
| **`sid_byte_sizes_match_sub_authority_counts`** | **5 个 SID 的字节数 = 8 + 4×子授权数** |
| `sid_from_string_rejects_garbage` | 非法 SID 报错 |
| `lookup_users_name_succeeds_without_admin` | `LookupAccountSidW` 不需提权 |

---

## 五、★★ 一处实测纠正

**我最初断言** `S-1-5-32-544` 是 **12 字节** → 测试失败。

**实际是 16 字节。**

**〔推导〕**
SID 布局：8 字节头 + 4 字节 × 子授权个数。
- `S-1-5-32-544`：rev=1, authority=5, 子授权=**[32, 544]** → **2 个** → 8+8 = **16**
- `S-1-5-18`：子授权=**[18]** → 1 个 → 12

**→ 我混淆了 `S-1-5-18`（1 个子授权）与 `S-1-5-32-544`（2 个）。**

**修正后补了 `sid_byte_sizes_match_sub_authority_counts`，逐条验证 5 个 SID 的
「字节数 = 8 + 4×子授权数」关系** —— 这样任何 SID 常量写错都会被捕获。

---

## 六、破坏验证（`break-test-i1.cjs`）

**8 场景全部断言失败 + 无害改动通过 + 文件完整性通过**

| # | 破坏 | 抓到者 |
|---|---|---|
| ① | 不接受 `ERROR_ALIAS_EXISTS(1379)` | 2 个测试 |
| ② | 不设 `UF_DONT_EXPIRE_PASSWD` | 2 个测试 |
| ③ | 新建账号带 `UF_ACCOUNTDISABLE` | 2 个测试 |
| ④ | 密码不四类优先（纯随机） | 2 个测试 |
| ⑤ | 不做 shuffle | `password_first_four_chars_are_shuffled` |
| **⑥** | **密码长度改成 12** | **原先未抓到 → 修测试后才抓到** |
| ⑦ | `NetUserAdd` 失败后不尝试改密码 | `user_add_failure_falls_back_to_password_reset` |
| ⑧ | Users 组查不到时阻断 | `users_group_lookup_failure_does_not_block` |
| ⑨ | 只改注释 | ✅ 不误报 |

### 6.1 ★★ 破坏验证暴露的真实测试缺陷（已修）

**场景⑥：密码长度改成 12 后测试仍然通过。**

**〔根因〕**
```rust
assert_eq!(pw.len(), PASSWORD_LEN, ...);   // ★ 期望值用了被测常量
```
常量改成 12 → 期望也跟着变 → 破坏未被捕获。

**〔修正〕**
```rust
assert_eq!(pw.len(), 24, ...);   // ★ 钉住字面值
```

**→ 这是「测试里不要用被测常量做期望值」的具体应用。**
**→ 同样的陷阱适用于 I1 的 `compute_user_flags`：若断言写成
`assert_eq!(f & UF_SCRIPT, UF_SCRIPT)`，而把 `UF_SCRIPT` 常量改成 0，
两边都是 0 → 也能通过。所以 `user_create_flags_contain_script_and_no_expire`
断言的是**字面值 `0x10201`**。**

---

## 七、构建产物检查

```text
[1] build --release    exit 0
[2] jlc-sandbox.exe (226 KB)
[3] --recon: exit=0, 612 字节
[4] lib 单测 103 passed（A10:10 + A11:9 + A12:18 + A6:20 + A9:11 + I1:29 + I1win:6）
    no_reparse 集成 6 passed
    acl_mutex 集成 5 passed
[5] ★ 确认未执行任何提权调用
```

---

## 八、★★★ INCONCLUSIVE（本项最重要的一节）

| 项 | 状态 |
|---|---|
| **`NetUserAdd` 的实际行为** | ⚠️ **从未执行**（需提权） |
| **`NetLocalGroupAdd` 的实际行为** | ⚠️ **从未执行** |
| **`NetUserSetInfo(1003)` 的实际行为** | ⚠️ **从未执行** |
| **`NetLocalGroupAddMembers` 的实际行为** | ⚠️ **从未执行** |
| 本机密码策略对生成的 24 位密码是否接受 | ⚠️ 未实测（实测已知 `min_passwd_len=0`，但未真正设过密码） |
| 建账号后能否 `LogonUser` | ⚠️ 未实测（依赖 I3） |

**〔为什么这些没测〕**
它们**需要管理员权限**，且会**真正修改你的系统**。

**〔依据强度〕**
- 逻辑层：**29 个 mock 测试全部通过**，破坏验证 8/8
- Win32 层：**逐行对照 codex 源码 + 编译期签名检查**
- 运行时：**未验证**

**→ 实际建账号前，必须在提权会话中先跑一次真实验证。**

**〔下一步建议〕**
实现 S1（提权 helper）后，在受控的一次安装里验证这四个调用。
在此之前，**不要声称 I1「已可用」** —— 只能说「逻辑已实现并测试，系统调用未验证」。
