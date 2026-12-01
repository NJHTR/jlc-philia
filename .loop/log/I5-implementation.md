# I5 实现日志：隐藏沙箱账号与 profile

**日期**：阶段二第 13 项（第 1 层第 5 项）
**设计文档**：`.loop/fusion/design/I5.md`
**源码依据**：codex `hide_users.rs`（**DSH 未实现此功能**）

---

## 一、为什么需要

沙箱账号会出现在 Windows 登录页与「其他用户」列表里。
用户看到 `JlcSandboxOffline` / `JlcSandboxOnline` → 困惑（不是他建的）。

**→ 从 `Winlogon\SpecialAccounts\UserList` 隐藏。**

---

## 二、★★★ 实测依据（`probe_hide_users`，本项的基础）

| 实测 | 值 |
|---|---|
| `RegCreateKeyExW(HKLM..., KEY_WRITE)` | **5 = `ERROR_ACCESS_DENIED`** |
| 自己的 profile `SetFileAttributesW` | **成功** |
| `C:\Users\Default` | **err=5**（别人的目录改不了） |

---

## 三、★★★★★ 由实测推出的最关键安全约束

### 3.1 危险链条

```text
① HKLM 需要提权     → ① 必须在提权 helper 里执行
② profile 只在该用户登录后存在 → ② 必须在以沙箱用户身份运行的进程里执行
```

**若放错位置：**

| 错误放置 | 后果 |
|---|---|
| ① 放 command-runner | 沙箱用户写 HKLM → **必然失败**（no-op） |
| **② 放 helper** | helper 是真实用户 → `USERPROFILE` = `C:\Users\NJHTR` → **会隐藏用户自己的 home！** |

### 3.2 ★ 为什么第二条是**灾难**而不是「失败」

**实测已证明：不提权也能改自己的 profile 属性（`SetFileAttributesW` → 成功）。**

→ 若在 helper 里调用 `hide_current_user_profile_dir()`：
```text
USERPROFILE = C:\Users\NJHTR
SetFileAttributesW(C:\Users\NJHTR, HIDDEN|SYSTEM) → 成功
→ 用户的 home 目录变成隐藏 + 系统目录
```

**这是静默的严重破坏** —— 不会报错，用户只是发现 home「不见了」。

### 3.3 codex 怎么处理

**codex 的 `hide_current_user_profile_dir` 没有防这个** ——
它只在注释里写「intentionally runs in the command-runner (as the sandbox user)」，
**依赖调用方放对位置。**

### 3.4 ★★★★★ 我方的加固：运行时断言

```rust
let current_user = backend.current_username()?;

if !current_user.eq_ignore_ascii_case(expected_user) {
    return ProfileHideOutcome::Refused {
        reason: format!(
            "当前用户是 {current_user}，不是预期沙箱账号 {expected_user} —— \
             拒绝隐藏 profile（否则会隐藏真实用户的 home 目录）"
        ),
    };
}
```

**关键点：**

| 决策 | 理由 |
|---|---|
| **拒绝执行**（不是 abort 安装） | 隐藏不是隔离能力 → best-effort 语义 |
| **打印醒目警告**（含 `★`） | 这是一个**本该被发现的设计错误**，必须让人看到 |
| **`eq_ignore_ascii_case`** | Windows 用户名大小写不敏感 |
| **读不到用户名时也拒绝** | **不能猜** —— 猜错就是灾难 |

**对称保护**：`restore_profile_attributes` 也过同样的断言（卸载路径同样危险）。

---

## 四、三个操作的失败方向（各不相同）

| 操作 | 失败方向 | 理由 |
|---|---|---|
| `hide_newly_created_users` | **best-effort**（记录不阻断） | 隐藏只是「好看」，不是隔离能力。若因隐藏失败就装不上沙箱 → **把便利当成了必需** |
| `hide_current_user_profile_dir` | **best-effort** | 同上 |
| **`unhide_sandbox_users`** | **必须报错** | 卸载的目标是「机器回到干净状态」。隐藏值残留 → 账号列表留着垃圾 → **卸载没完成** |

**〔「键/值不存在」在卸载时视为成功〕**
来源：codex `hide_users.rs:45-47, 57-59`
值本来就没有 → 已经是干净状态 → 成功。

---

## 五、`UserList` 值语义（容易搞错）

| 状态 | 含义 |
|---|---|
| **值不存在** | 未指定 → **显示** |
| **值为 0** | 明确隐藏 |
| 值为非 0 | 明确可见 |

**→ 只有「存在且为 0」才算隐藏。**

**〔为什么用 `0` 而不是删除〕**
删除 = 「不指定」= 显示。写 `0` 才是「明确隐藏」。

**有测试 `only_zero_is_hidden` + 破坏场景④。**

---

## 六、两处属性位处理

### 6.1 必须同时设 `HIDDEN | SYSTEM`

来源：codex `hide_users.rs:168-169`（`PROFILE_HIDDEN_ATTRS = 0x6`）。

### 6.2 ★ 必须保留原有属性位

```rust
let new_attrs = attrs | PROFILE_HIDDEN_ATTRS;   // ★ 用 OR
```

**〔若写成直接覆盖〕**
```rust
let new_attrs = PROFILE_HIDDEN_ATTRS;   // 破坏：清掉 DIRECTORY 等其它位
```
→ 会清掉 `FILE_ATTRIBUTE_DIRECTORY` → 目录不再被识别为目录 → **严重破坏**。

**有测试 `profile_hide_sets_hidden_and_system` 断言 `0x10`（DIRECTORY）被保留 + 破坏场景⑥。**

---

## 七、我方额外加的（codex 没有）

| 项 | 理由 |
|---|---|
| **`RestoreOutcome` / `restore_profile_attributes`** | codex 卸载时不恢复 profile 属性。但若用户后来要用这个账号登录（调试），profile 隐藏 → 资源管理器看不到 → 困惑 |
| **`ProfileHideOutcome` 五态** | 每种处置不同：`Refused`（设计错误，醒目）/ `Skipped`（正常）/ `AlreadyHidden`（正常）/ `Failed`（可忽略） |
| **`summarize` 诊断汇总** | codex 只 `eprintln!`；我方返回结构化结果供调用方组装诊断报告 |

---

## 八、测试（27 个）

| 组 | 数量 | 覆盖 |
|---|---|---|
| 常量 | 1 | 隐藏值 0 / 属性 0x6 / 路径含关键片段 |
| `UserListEntry` | 3 | from_dword / **只有 0 才隐藏** / needs_write 语义 |
| `hide` | 5 | 写 0 / 跳过已隐藏 / 覆盖可见值 / **失败记录不阻断** / 多账号 |
| `unhide` | 3 | 删除 / **不存在视为成功** / **严格报错** |
| **`hide_profile`** | 8 | **★★★ 用户不匹配拒绝** / 大小写不匹配拒绝 / **大小写匹配允许** / 设两个位并保留原属性 / 已隐藏跳过 / **profile 缺失 Skipped** / 失败不 panic / **读不到用户名也拒绝** |
| `restore` | 3 | 去两个位保留其它 / **用户不匹配拒绝** / 正常属性 no-op |
| `summarize` | 2 | 含全部部分 / 空结果不产生条目 |
| note | 2 | 拒绝含 `★` / 已隐藏无 note |

---

## 九、破坏验证（`break-test-i5.cjs`）

**8 场景全部断言失败 + 无害改动通过 + 文件完整性通过（首次即通过）**

| # | 破坏 | 抓到者 |
|---|---|---|
| **①** | **★★★★★ 去掉运行时断言** | 2 个测试（含 `refuses_when_user_mismatch`） |
| ② | 卸载改 best-effort | `unhide_is_strict_about_failures` |
| ③ | 安装改阻断 | `hide_failure_is_recorded_not_blocking` |
| ④ | 「不存在」当隐藏 | 4 个测试 |
| ⑤ | 已隐藏仍重写 | `hide_skips_already_hidden` |
| ⑥ | **覆盖属性位（清 DIRECTORY）** | `profile_hide_sets_hidden_and_system` |
| ⑦ | profile 缺失报 Failed | `profile_hide_skips_when_profile_missing` |
| ⑧ | restore 去掉断言 | `restore_refuses_when_user_mismatch` |
| ⑨ | 只改注释 | ✅ 不误报 |

**〔场景④ 的 `delta=0` 是正常的〕**
`Absent` → `Hidden` 长度相同 → delta=0，但它**确实抓到了 4 个断言失败**。

---

## 十、构建产物检查

```text
[1] build --release    exit 0
[2] jlc-sandbox.exe (226 KB)
[3] --recon: exit=0, 612 字节
[4] lib 单测 288 passed
    no_reparse 集成 6 passed
    acl_mutex 集成 5 passed
```

---

## 十一、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| **`RegCreateKeyExW` 的真实调用** | ⚠️ **未执行** —— `HideBackend` 是 trait，测试全用 mock |
| **`SetFileAttributesW` 的真实调用** | ⚠️ **未执行**（见上） |
| **★★★ 「隐藏后能否正常 `LogonUser`」** | ⚠️ **完全未验证** —— 这是设计阶段就标为 INCONCLUSIVE 的关键问题 |
| UserList 隐藏的实际效果（登录页是否真的不显示） | ⚠️ 未实测（需提权 + 注销观察） |
| `SYSTEM` 属性是否会让某些工具出问题 | 未实测 |
| profile 隐藏后沙箱进程能否正常读写自己的 profile | 未实测 |

### 11.1 ★★★ 最重要的未验证问题

**「`UserList` 隐藏后，`LogonUser` 还能成功吗？」**

**〔为什么这是关键〕**
若隐藏导致 `LogonUser` 失败 → **整个账号隔离路径崩溃**
（安装时隐藏 → 运行时登录失败 → 无法创建沙箱进程）。

**〔为什么没验证〕**
1. 需要**提权**才能写 UserList
2. 需要**真实创建账号**（I1 的系统调用层也未验证）
3. 需要注销/重登观察登录页

**〔代码层面的保守处置〕**
本项实现的是**隐藏逻辑**，不涉及登录。
→ 隐藏与登录是**独立的两条路径**（UserList 只影响 Winlogon UI 的枚举）。
→ **推断**：隐藏不影响 `LogonUser`（后者走 LSA 认证，不查 UserList）。

**〔但这是推断，不是实测〕**
**→ 必须标注 INCONCLUSIVE。**
**→ 实际安装前必须在提权会话里验证：隐藏 → LogonUser → 成功。**

**〔如果验证失败怎么办〕**
UserList 隐藏是**可选的装饰**（`hide_newly_created_users` 是 best-effort）。
→ 若影响登录，直接**不调用**它即可，不影响核心隔离能力。

---

## 十二、诚实总结

**A8 与 I5 是两个不同性质的项：**

| 项 | 逻辑层 | 系统调用层 |
|---|---|---|
| A8 | ✅ 29 测试 + 8 破坏场景 | ⚠️ **零行** |
| I5 | ✅ 27 测试 + 8 破坏场景 | ⚠️ **零行** |

**→ 这两项都是「逻辑已实现并充分测试，系统调用未实现」。**

**→ 不能声称它们「已可用」。**
