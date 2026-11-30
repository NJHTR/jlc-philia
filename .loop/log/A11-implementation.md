# A11 实现日志：ACL 变更前的所有者校验

**日期**：阶段二第 2 项
**设计文档**：`.loop/fusion/design/A11.md`
**源码依据**：`codex-rs/windows-sandbox-rs/src/acl.rs:300`（`path_has_trusted_system_owner`）

---

## 一、实现内容

**文件**：`sandbox/src/owner_check.rs`（405 行）

### 1.1 ★★★ 我方对 codex 的关键修正

**codex 的判据（`acl.rs:300-316`）：**

```rust
pub fn path_has_trusted_system_owner(path: &Path) -> Result<bool> {
    let mut administrators = resolve_sid("Administrators")?;
    let mut system = resolve_sid("SYSTEM")?;
    let mut trusted_installer = sid_bytes_from_string(TRUSTED_INSTALLER_SID)?;
    let trusted_sids = [administrators, system, trusted_installer];
    path_owner_matches(path, &trusted_sids)
}
```

**→ 只认 {Administrators, SYSTEM, TrustedInstaller} 三个。**

**〔问题〕**
**正常用户自己建的目录，所有者就是自己** —— 不是这三个。
若照抄，`can_mutate` 对**所有正常场景返回 false** → 沙箱完全不能用。

**〔为什么 codex 能这么写〕**
`path_has_trusted_system_owner` 是给 **shadow check** 用的
（检查「系统目录是否被可信主体拥有」），**不是**给「能不能改」用的。
我曾误把它当成后者 —— 设计文档已记录这个纠正。

**〔我方判据〕**

```rust
pub fn check_owner(path: &Path) -> Result<OwnerVerdict, String> {
    let owner = read_owner_sid(path)?;

    // ① 自己拥有 → 可以改
    if sid_eq(&owner, &current_user_sid()?) {
        return Ok(OwnerVerdict::SelfOwned);
    }

    // ② 可信系统主体 → 可以改
    for name in ["SYSTEM", "Administrators"] { /* LookupAccountNameW */ }
    // TrustedInstaller 必须硬编码
    if let Ok(s) = sid_from_string(TRUSTED_INSTALLER_SID) { ... }

    // ③ 其它 → 不可信
    Ok(OwnerVerdict::NotTrusted { owner_sid })
}
```

### 1.2 ★★ 用枚举而不是 bool（我方改进）

```rust
pub enum OwnerVerdict {
    SelfOwned,
    TrustedSystem,
    NotTrusted { owner_sid: String },
}
```

**〔为什么〕**
「所有者不可信」与「读不到所有者」需要**不同处置**：
- `NotTrusted` → grant 拒绝，但**诊断只是警告**（可以继续其它操作）
- `Err`（读失败）→ **阻断**（无法判断就不能操作）

codex 用 `anyhow::Result<bool>`，两者都塌缩成「Err 或 false」，**区分不了**。

### 1.3 ★ TrustedInstaller 必须硬编码（实测依据）

```rust
pub const TRUSTED_INSTALLER_SID: &str =
    "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464";
```

**〔为什么不能 `LookupAccountNameW`〕**
**实测（`probe_sid`）**：`LookupAccountNameW("TrustedInstaller")` **失败** ——
它属于 `S-1-5-80-*`（服务 SID），不是本地账号。

**〔为什么 `SYSTEM`/`Administrators` 可以用名字〕**
**实测（`probe_sid`）**：
- `LookupAccountNameW("SYSTEM")` → `S-1-5-18` ✅
- `LookupAccountNameW("Administrators")` → `S-1-5-32-544` ✅
- `LookupAccountNameW("管理员")` → **失败**

**→ 英文 canonical 名语言无关，可以用；中文名不行。**

---

## 二、测试（9 个）

| 测试 | 覆盖 |
|---|---|
| `trusted_installer_sid_parses` | SID 结构（**子授权 6 个，实测修正**） |
| `resolve_system_sid` | `SYSTEM` → `S-1-5-18` |
| `resolve_administrators_sid` | `Administrators` → `S-1-5-32-544` |
| `sid_string_roundtrip` | SID 字符串互转 |
| `current_user_sid_is_readable` | 当前用户 SID 可读 |
| **`self_owned_directory_is_mutable`** | **自己建的目录 → `SelfOwned`（我方修正的核心）** |
| `system_directory_is_trusted` | `C:\Windows` → `TrustedSystem` |
| `missing_path_returns_err` | **不存在的路径 → `Err`（不是 `false`）** |
| `owner_verdict_can_mutate_semantics` | `can_mutate` 语义 |

### 2.1 ★ 一处修正：SID 子授权计数

**我最初写 `assert_eq!(s[1], 5, "子授权计数应为 5")` → 测试失败。**

**〔为什么〕**
`S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464`
分解：`rev=1, authority=5, 子授权 = [80, 956008885, 3418522649, 1831038044, 1853292631, 2271478464]`
**共 6 个，不是 5。**

**→ 改成实测值 6，并加字节数断言 `8 + 4*6 = 32`。**

**〔这是「不猜测」的一次应用〕**
我凭印象写 5，实际是 6。测试立即暴露。

---

## 三、破坏验证（`.loop/fusion/break-test-a11.cjs`）

**5 个破坏场景全部被抓 + 无害改动不误报**

| # | 破坏 | 抓到者 | 结果 |
|---|---|---|---|
| ① | 去掉「自己拥有 → 允许」 | `self_owned_directory_is_mutable` | ✅ |
| ② | 去掉 TrustedInstaller 硬编码 | `system_directory_is_trusted` | ✅ |
| ③ | 「读不到 → Err」改成「读不到 → 空 SID」 | `missing_path_returns_err` | ✅ |
| ④ | 子授权计数改回 5 | `trusted_installer_sid_parses` | ✅ |
| ⑤ | `can_mutate` 永远返回 true | `owner_verdict_can_mutate_semantics` | ✅ |
| ⑥ | 只改注释 | —— | ✅ 不误报 |

### 3.1 ★★ 场景①的意义

**「去掉 SelfOwned 分支」= codex 原样照抄的效果。**

**测试立即失败 → 证明我方修正是必需的，不是我多此一举。**

---

## 四、构建产物检查

```text
[1] cargo build --release    exit 0
[2] jlc-sandbox.exe (226 KB) + probe_abs_check.exe (114 KB)
[3] --recon: exit=0, 612 字节  ✅
[4] lib 单测 19 passed（A10 的 10 + A11 的 9）
    集成测试 6 passed
```

---

## 五、本会话方法误报累计 16 次

| # | 误报 | 根因 |
|---|---|---|
| 14 | 破坏验证只跑集成测试就够 | ADS 单测在 lib 里 |
| 15 | `is_absolute()` 检查冗余 | `C:data` 是反例 |
| **16** | **A11 破坏验证「恢复后失败」** | **编译错误被当成测试失败，`failed=-1`** |

**〔第 16 次的处理〕**
诊断脚本（`diag-a11-restore`）证实：源文件恢复正确，五次连跑都 9 passed。
**→ 根因是脚本解析：某个破坏导致编译错误 → 没有 `test result` 行 → `failed=-1`。**
**→ 修正：区分 `compile_error` / `test_fail` / `pass` 三种状态。**

---

## 六、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| `NotTrusted` 的实际场景未测 | 需要一个「所有者是别人」的目录（需提权创建） |
| AD 域环境下的所有者 SID | 本机不在域 |
| 所有者是**组**而非用户的情况 | 未测 |

**→ 这三项需在实现阶段（有账号、有提权）补测。**
