# codex `acl.rs:918-920` 语义补全（第 72 项）

**日期**：阶段二第 72 项
**来源缺口**：`codex-916-branch`（INCONCLUSIVE → 已关闭）
**源码依据**：`codex-rs/windows-sandbox-rs/src/acl.rs`
- **`:902-924`**（`add_deny_ace` 的降级路径）
  - `:903-907`（尝试 `READ_CONTROL | WRITE_DAC`）
  - **`:910-914`**（失败 → **降级重开只读句柄**）
  - **`:916`**（`Read` 类型还要 `ensure_handle_is_not_filesystem_root`）
  - **`:918-920`**（**ACE 已存在 → `Ok(false)`** —— 幂等）
  - `:921-922`（否则返回**原始错误**）

---

## 一、★★★★★ 缺口的确切内容

### 1.1 codex 的降级路径

```rust
let handle = match OpenOptions::new()
    .access_mode(READ_CONTROL | WRITE_DAC)      // ← 需要提权
    .open(path)
{
    Ok(handle) => handle,
    Err(write_error) => {
        // ★ 降级：只读句柄
        let read_handle = OpenOptions::new()
            .access_mode(READ_CONTROL)
            .open(path)?;

        // ★★★ :916 —— Read 类型还要查「不是文件系统根」
        if matches!(kind, DenyAceKind::Read) {
            ensure_handle_is_not_filesystem_root(&read_handle, path)?;
        }

        // ★★★★ :918-920 —— 若 ACE 已存在 -> Ok(false)（幂等）
        if deny_ace_already_present(&read_handle, path, psid, kind)? {
            return Ok(false);
        }

        // ★ 否则原样报错（保留原始错误）
        return Err(write_error).context("open deny ACL target for update");
    }
};
```

### 1.2 ★★★★★ 我方原本的实现

**`acl_win.rs:889-959`（`write_deny_ace`）：**
```rust
// ① root 检查（路径级）✅
if looks_like_filesystem_root(path) { return Err(...) }

// ② Read 类型的句柄级 root 检查 ✅
if kind == Read {
    let file = File::open(path)?;
    ensure_file_is_not_root(&file, path)?;
}

// ③ 直接写
write_ace_with(path, sid, kind.mask(), DENY_ACCESS, |dacl, sid_ptr| ...)
```

**`write_ace_with:774-776`：**
```rust
if !info.dacl.is_null() && unsafe { already(info.dacl, owned.psid.0) } {
    return Ok(());       // ← ★★★★★ ACE 已存在 -> 静默返回成功
}
```

**`deny_ace.rs:356-359`（`add_deny_ace_persisted`）：**
```rust
backend.write_deny_ace(path, sid, kind)?;
Ok(DenyOutcome::Added)   // ← ★★★★★ 无条件 Added
```

---

## 二、★★★★★ 真实缺陷（本轮修复）

### 2.1 缺陷：「本来就有」被报告成「真的加了」

**〔★★★★★ 后果〕**
1. `has_deny_ace` 返回「不存在」（快速路径）
2. **另一个进程在此期间加了同一个 ACE**
3. `write_ace_with` 内部的 `already()` 检测到 → 返回 `Ok(())`
4. `add_deny_ace_persisted` **无条件**返回 `Added`
5. 调用方认为「需要持久化」→ **写一条指向**别人加的** ACE 的记录**
6. **卸载时撤销它 → 破坏别人的 ACL**

**〔★★★ 而且日志已在步骤 ②（`record_grant`）写过〕**
所以第 5 步的「写日志」实际上发生在更早 —— **日志里已有一条不该有的记录**。

**〔★★★★ 与 codex 的差异〕**
codex 的 `Ok(false)` 明确区分「真的加了」与「本来就有」→ 调用方不会误持久化。

### 2.2 ★★★★★ 修复

**① `DenyAclBackend::write_deny_ace` 返回 `Result<bool, String>`**

```rust
/// # 返回
/// - `Ok(true)`：**真的加了**
/// - `Ok(false)`：**本来就有**（没做任何事）
fn write_deny_ace(&mut self, path: &Path, sid: &str, kind: DenyAceKind)
    -> Result<bool, String>;
```

**② `write_ace_with` 返回 `Result<bool, String>`**

```rust
// ACE 已存在 -> Ok(false)（照 codex :918-920 的 Ok(false) 语义）
if !info.dacl.is_null() && unsafe { already(info.dacl, owned.psid.0) } {
    return Ok(false);
}
...
Ok(true) /* ★ 真的加了 */
```

**③ `add_deny_ace_persisted` 用返回值**

```rust
let added = backend.write_deny_ace(path, sid, kind)?;

Ok(if added {
    DenyOutcome::Added
} else {
    DenyOutcome::AlreadyPresent
})
```

---

## 三、★★★★ 与 codex 的**位置差异**（如实记录）

| 维度 | codex | 我方 |
|---|---|---|
| 检查顺序 | **先尝试写**，失败才降级去查 | **先查**（`has_deny_ace`），再写 |
| 「已存在」判定 | 降级路径里 `deny_ace_already_present` | `write_ace_with` 内部的 `already()` |
| 返回值 | `Ok(false)` | `Ok(false)` ✅ **现在一致** |

**〔★★★★★ 为什么我方「先查后写」也合理〕**
- 我方 `has_deny_ace` 用**只读**句柄（不需要 `WRITE_DAC`）
- 已存在 → **根本不尝试写** → 省一次 DACL 操作
- codex 的顺序是「先试写」（因为它需要区分「无权限」与「已存在」）

**〔★★★ 但两种顺序**都必须**处理竞态** —— 这就是本项修复的核心。〕

---

## 四、测试（1097 个，新增 3 个）

| 测试 | 覆盖 |
|---|---|
| **★★★★★ `write_returning_false_yields_already_present`** | **write 返回 false → `AlreadyPresent`** |
| **★★★ `write_returning_true_yields_added`** | 对照：true → `Added` |
| `added_and_already_present_are_distinct` | 两变体不同 + `did_add()` |

### 4.1 ★★★★★ 最关键的测试

**〔模拟竞态〕**
```rust
impl DenyAclBackend for RaceMockBackend {
    fn has_deny_ace(...) -> Result<bool, String> {
        Ok(false)          // ★ 说「不存在」（模拟查到之后被别人加上）
    }
    fn write_deny_ace(...) -> Result<bool, String> {
        self.write_calls += 1;
        Ok(false)          // ★★★★★ 返回 false = 「本来就有」
    }
}

let out = add_deny_ace_persisted(&mut be, dir, "S-1-1-0", DenyAceKind::Read, None)?;
assert_eq!(out, DenyOutcome::AlreadyPresent,
    "★★★★★ write 返回 false 时必须得到 AlreadyPresent");
```

**〔★★★★ 若返回 `Added` → 调用方会持久化一条指向**别人加的** ACE 的记录 → 卸载时破坏别人的 ACL。〕**

---

## 五、破坏验证（`break-test-ace916.cjs`）

**〔★★ 双文件（`deny_ace.rs` + `acl_win.rs`）→ 两个备份映射。〕**

| # | 破坏 | 预期 |
|---|---|---|
| **①** | **`add_deny_ace_persisted` 忽略 bool（恒 `Added`）** | 捕获 |
| **②** | **`write_ace_with` 早返回反转（`Ok(true)`）** | 捕获 |
| **③** | **`write_ace_with` 成功返回反转** | 捕获 |
| ④ | 只改注释 | 不误报 |

---

## 六、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| **★★★ `:910-923` 的「降级重开只读句柄」未实现** | ⚠️ 我方 `has_deny_ace` **本身就是**只读句柄 → **等价**，但路径不同 |
| **★★ `ensure_handle_is_not_filesystem_root` 的时机** | ⚠️ codex 在**降级句柄上**再查一次；我方在 `write_deny_ace` 里用独立 `File::open` 查 → **等价** |
| **★★ 跨进程竞态未实测** | ⚠️ 测试用 mock 模拟，**真实双进程竞态未测** |

### 6.1 ★★★★★ 如实标注：**降级路径的形式不同**

**〔codex 的形态〕** 同一个函数里「先试写、失败降级」。

**〔我方的形态〕** 两个函数分工：
- `has_deny_ace`（只读，不需 `WRITE_DAC`）→ 先查
- `write_deny_ace`（需 `WRITE_DAC`）→ 后写

**〔★★★★ 语义等价性〕**
- codex：无提权 + ACE 已存在 → `Ok(false)`
- 我方：无提权 + ACE 已存在 → `has_deny_ace` 返回 true → `AlreadyPresent`（**不尝试写**）

**〔★★★ 差异：我方**根本不会**尝试 `WRITE_DAC`（更快）；codex 会尝试一次（多一次系统调用）。〕**
**〔★ 行为结果一致 → 不是缺陷。〕**

**〔★★★★ 但**竞态**下两者都需要 `write_ace_with` 的 `already()` 兜底 —— 本项已补。〕**

---

## 七、下一步

**剩余 INCONCLUSIVE（7 个）：**

| 缺口 | 可修性 |
|---|---|
| **`G4-wire`** | **可修（哈希注入）** |
| `G9-verify` / `G5-elevated` / `G8-fqdn-env` | 需提权/域环境 |
| `IPC-client-dacl` / `IPC-client-3` / `IPC-client-spawn-success` | 需双用户/密码 |

**→ 下一步：`G4-wire`（哈希注入 + `gate_helper_launch` 接线）。**
