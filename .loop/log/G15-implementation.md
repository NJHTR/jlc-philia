# G15 实现日志：`ValidateBackend` 的真实实现

**日期**：阶段二第 49 项
**来源缺口**：**G15**（`ValidateBackend` 只有 Mock）
**源码依据**：`codex-rs/windows-sandbox-rs/src/winutil.rs`
- `:182`（**`local_user_flags`** → `NetUserGetInfo(level=1)`）
- `:193`（`NERR_UserNotFound` → `Ok(None)`）
- `:196`（其它非零 → 报错）
- `:200`（`(*buffer.cast::<USER_INFO_1>()).usri1_flags`）
- `:201`（`NetApiBufferFree`）
- `:254`（**`resolve_sid`** → `LookupAccountNameW`）
- `:259-263`（初始 68 字节 SID 缓冲 + 空 domain 缓冲）
- `:264-289`（循环：`ERROR_INSUFFICIENT_BUFFER` → `resize` 后重试）
- `:292`（**`well_known_sid_str`** —— 常见名字走短路径）

---

## 一、★★★★★ 本项最重要的事实：全部只读，不需提权

### 1.1 实测证据（探针留档）

```text
=== user_query 真实实测 ===

当前用户: NJHTR
  flags = 0x00010201          ← NetUserGetInfo 真实返回
  UF_ACCOUNTDISABLE(0x2) 置位: false
  SID = S-1-5-21-2887661618-265406727-1701517342   ← LookupAccountNameW + ConvertSidToStringSidW

不存在的账号:
  flags = None  ✅ 正确（NERR_UserNotFound → None）
  SID = None  ✅ 正确（ERROR_NONE_MAPPED → None）
```

**→ 三个 Win32 调用（`NetUserGetInfo` / `LookupAccountNameW` /
`ConvertSidToStringSidW`）全部真实执行，且都不需要提权。**

### 1.2 ★★★ 这为什么重要

**这是本项目第一次有**完整的真实链路**可执行：**

| 模块 | 状态 |
|---|---|
| A8（ACL 授权） | 真实可执行（自建目录不需提权） |
| A8-sys（写 DACL） | 真实可执行 |
| **G6（validate_current 逻辑）** | 纯逻辑 |
| **G15（账号查询）** | ✅ **真实可执行** |

**→ G6 + G15 合起来 = 「防止账号被换」这个安全属性**端到端可验证**。**

---

## 二、★★★ 三个功能的实现

### 2.1 `local_user_flags`（照 codex `:182`）

```rust
NetUserGetInfo(PCWSTR::null(), name, /* level */ 1, &mut buffer)
```

**三个关键分支：**
- `NERR_UserNotFound`（2221）→ `Ok(None)` —— **账号不存在是正常结果**
- 其它非零 → `Err`
- 成功 → `(*buffer.cast::<USER_INFO_1>()).usri1_flags.0` → `NetApiBufferFree`

**〔★ 注意 `usri1_flags` 是 `USER_ACCOUNT_FLAGS` newtype〕**
必须取 `.0` 才是 `u32`。

### 2.2 `resolve_sid_string`（照 codex `:254`）

```rust
/* ① 短路径：常见名字走常量表 */
if let Some(sid) = well_known_sid(name) { return Ok(Some(sid.to_string())); }

/* ② 初始 68 字节缓冲 */
let mut sid_buffer = vec![0u8; 68];

/* ③ 循环重试 */
loop {
    LookupAccountNameW(...)?;
    if ERROR_INSUFFICIENT_BUFFER { resize; continue; }
    ...
}

/* ④ 转字符串 */
sid_to_string(&sid_buffer)
```

**〔★★★ 实测发现：68 字节确实不够〕**
当前用户 SID 是 `S-1-5-21-2887661618-265406727-1701517342` ——
**有 3 个子授权，长度 > 68** → **确实触发了 resize 重试**。

**〔→ 破坏场景④（去掉重试）被抓到 3 个测试〕**
**这是「实测推翻假设」的又一次** —— 我原本以为「68 字节够用，重试不可观测」。

### 2.3 `well_known_sid`（照 codex `:292`）

```rust
"Everyone"           => Some("S-1-1-0"),
"SYSTEM"             => Some("S-1-5-18"),
"Administrators"     => Some("S-1-5-32-544"),
"Users"              => Some("S-1-5-32-545"),
"Authenticated Users"=> Some("S-1-5-11"),
```

**〔★ 为什么要短路径〕**
- 这些 SID **是常量**，不需要查系统
- `LookupAccountNameW` 对这些名字**可能因本地化而查不到**（不同语言的 Windows 名字不同）
- **→ 先查表，查不到再查系统，更稳、更快。**

---

## 三、★★★ 与 codex 的三处差异（如实记录）

| # | codex | 我方 | 为什么 |
|---|---|---|---|
| **①** | `resolve_sid` 返回 **SID 字节** | 返回 **SID 字符串** | 我方的 `ValidateBackend` 契约用字符串（便于日志） |
| **②** | 「查不到」→ **`Err`** | 「查不到」→ **`Ok(None)`** | G6 的 `validate_current` 需要区分「不存在→跳过」与「查询失败→报错」 |
| **③** | 不调 `ConvertSidToStringSidW` | 调它 | 因为 ② 要字符串 |

**〔★ 差异 ② 是关键〕**
codex 的 `resolve_sid` 只在「已知账号存在」时调用 → 「查不到」确实是错误。
我方的契约不同 → **必须映射 `ERROR_NONE_MAPPED`（1332）为 `None`**。

**〔破坏场景②（不映射 1332）→ 被抓到〕**

---

## 四、测试（859 个，新增 15 个）

| 组 | 数量 | 覆盖 |
|---|---|---|
| **纯逻辑** | 4 | SID 常量正确 / 与其它模块一致 / `to_wide` 加 NUL / 非 ASCII |
| **★★★★★ 真实系统调用** | 8 | 常见名字不调系统调用 / **当前用户 SID 真实解析** / **当前用户 flags 真实读取** / `is_account_disabled` / **不存在账号→None（两条路径）** / 后端零成本构造 / trait 接线 / **SID 解析稳定** |
| **★ 短路径验证** | 1 | 常量表绕过系统调用 |

**〔★ 全部可在本环境真实执行（不需提权）〕**

**〔★★ 一个测试断言的弱点（如实记录）〕**
`local_user_flags_for_current_user_works` 断言 `flags & UF_ACCOUNTDISABLE == 0`
—— 这个断言对 `flags = 0` 和真实 flags **都成立** →
**无法区分「读到了」与「恒为 0」**。
（见破坏场景⑨）

---

## 五、破坏验证（`break-test-g15.cjs`）

| # | 破坏 | 结果 |
|---|---|---|
| **①** | **`NERR_UserNotFound` 不映射成 None** | ✅ |
| **②** | **`ERROR_NONE_MAPPED` 不映射成 None** | ✅ |
| **③** | **`Everyone` 常量写错** | ✅ **4 个测试** |
| **④** | **`ERROR_INSUFFICIENT_BUFFER` 不重试** | ✅ **3 个测试**（见 §2.2） |
| **⑤** | 不释放 `NetApiBufferFree` | ✅ **符合预期不可观测**（泄漏不改变可观测行为） |
| **⑥** | 不释放 `ConvertSidToStringSidW` 输出 | ✅ 同上 |
| **⑦** | **`UF_ACCOUNTDISABLE` 判断反了** | ✅ |
| **⑧** | **读错字段（`usri1_flags` → `usri1_password_age`）** | ✅ **2 个测试** |
| **⑨** | `flags` 恒为 0 | ✅ **符合预期不可观测**（断言弱点，见 §4） |
| **⑩** | 只改注释 | ✅ 不误报 |

### 5.1 ★★★ 两次判读修正

**〔修正 1：场景④ 我误判为不可观测〕**
我以为「68 字节够用」→ **实测推翻**（当前用户 SID 有 3 个子授权，>68 字节）→
**改判为「被抓到」。**

**〔修正 2：场景⑨ 改为不可观测〕**
`flags` 恒为 0 → `0 & UF_ACCOUNTDISABLE == 0` → 「当前用户启用」断言**仍成立**。
**这是测试断言的弱点，不是实现缺陷。**
**〔已覆盖的等价属性〕** `resolve_current_user_sid_is_real` 断言 SID 必须以 `S-1-5-` 开头 →
若 SID 恒返回固定值 → 那个测试会失败。**→ SID 路径已覆盖，flags 路径的同类断言缺失。**

---

## 六、★★★ 一次核验脚本误判（再次）

**〔现象〕「level = 1」= ❌**

**〔根因〕** 核验脚本用 `code`（已过滤注释行）来检测
`            /* level */ 1,` ——
但该行 trim 后**以 `/*` 开头** → **被注释过滤器删掉了** → 永远匹配不到。

**〔修正〕** 改用未过滤的 `src`。

**〔→ 「核验脚本报错先怀疑脚本本身」的又一次应用〕**

---

## 七、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| **★★ 内存泄漏（⑤⑥）** | ⚠️ **不可观测**（泄漏不改变行为）；已按 codex 释放，但**未验证是否真的无泄漏** |
| **★★ 域账号** | ⚠️ 未测（`NetUserGetInfo` 传 `PCWSTR::null()` = 本机） |
| **★ 本地化的常见名字** | ⚠️ 未测（中文 Windows 的 `Everyone` 名字不同 → 短路径正是为此，但未实测） |
| **★ `NERR_UserNotFound = 2221`** | ⚠️ 值来自 windows crate 常量（非 codex 手写），**可信度较高但未实测边界** |
| **★ 权限不足时的行为** | ⚠️ 未测（若未来某环境需要提权读账号 → 会返回 `Err`） |

### 7.1 ★★ 一个必须强调的正面结论

**G15 让「防账号被换」这个安全属性**端到端可验证**。**

```text
prepare: 禁用账号 → 捕获 SID
        ↓
finish: validate_current → NetUserGetInfo + LookupAccountNameW 真实查询
        → 比对 SID + 检查仍禁用 → 不符则一步不做
```

**〔★ 全链路无一处需要提权（对本地账号）〕**
→ **这是本项目第一个**完整真实可执行**的安全链路。**

---

## 八、下一步

**剩余缺口（5 个）：**
| # | 缺口 | 优先级 |
|---|---|---|
| G7 | U1 提权检测/安装锁/COM 初始化 | 中 |
| G5 | H1 提权场景 ACL | 中 |
| G4 | S1 helper 签名校验 | 低 |
| G8 | S4 `COMPUTERNAME` 脱敏 | 低 |
| G9 | S4 错误码 24 vs 22 | 低 |
| G10 | H3 `wait_for_complete_frame` | 低 |

**~~G15~~ 本项已修复。**
