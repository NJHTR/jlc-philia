# H1-acl 实现日志：ACL 接线 + A8 的一个真实缺陷修正

**日期**：阶段二第 26 项（补齐 H1 的核心安全意义）
**前置**：H1 物化（第 25 项）已实现复制，但**没设 ACL** → 物化无安全意义
**源码依据**：
- codex `helper_materialization/copy.rs`（复制逻辑）
- codex `setup_provisioning/sandbox_users.rs:425`（SDDL `D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GA;;;{sid})`）
- codex `setup_provisioning/sandbox_users.rs:429`（`ConvertStringSecurityDescriptorToSecurityDescriptorW`）
- codex `setup_provisioning/sandbox_users.rs:445`（**用 `SECURITY_ATTRIBUTES` 在 `CreateFileW` 时指定 SD**）

---

## 一、★★★★★ 本轮最重要的发现：A8 的一个真实缺陷

### 1.1 探针一（`probe_self_acl`）：能否对自己的目录设保护 ACL？

**结论：✅ 可以，不需要提权。**

但发现了一个**异常现象**：

```text
[3] 调用 apply_protected_sddl...  ✓ 成功

[4] 设置后的 ACL:
    NT AUTHORITY\SYSTEM:(F)              ← 新的显式 ACE
    BUILTIN\Administrators:(F)
    NJHTR\NJHTR:(F)
    NT AUTHORITY\SYSTEM:(I)(OI)(CI)(F)   ← ★ 旧的继承 ACE 仍在！
    BUILTIN\Administrators:(I)(OI)(CI)(F)
    NJHTR\NJHTR:(I)(OI)(CI)(F)
    
    含 (I) 继承标记: true → ⚠ 保护 ACL 没生效
```

**→ ACL 变成 6 个 ACE（3 个新显式 + 3 个旧继承），`D:P` 没生效。**

### 1.2 探针二（`probe_acl_protected`）：找出根因

**对比两种 `securityinfo` 参数：**

| 方案 | 传入的 securityinfo | 继承 ACE 数 |
|---|---|---|
| **A**（我方原实现） | 只 `DACL_SECURITY_INFORMATION` | **3（保留！）** |
| **B**（修正） | `DACL \| PROTECTED_DACL_SECURITY_INFORMATION` | **0（移除）** |

**实测输出：**
```text
[3] 方案 A：只传 DACL_SECURITY_INFORMATION
    结果: Win32 0
    继承 ACE 数: 3

[4] 方案 B：DACL | PROTECTED_DACL
    结果: Win32 0
    继承 ACE 数: 0
```

### 1.3 ★★★★★ 根因

**`D:P` 在 SDDL 里只是把 `SE_DACL_PROTECTED` 标志设在**解析出的 SD 上**，
而 `SetNamedSecurityInfoW` 的 `securityinfo` 参数才决定**要改哪些字段**。**

- 只传 `DACL_SECURITY_INFORMATION` → **只替换 DACL 内容，不改 protected 标志**
  → 系统仍认为该 DACL 可继承 → **继承 ACE 被重新合并进来**
- 传 `DACL | PROTECTED_DACL` → 同时设 protected 标志 → **继承 ACE 被移除**

### 1.4 ★★★ 这个缺陷的影响范围

**`apply_protected_sddl` 被两处调用：**
1. **I4 的 `protected_sddl`**（setup marker 文件）
2. **H1 的 `.sandbox-bin/`**（本次新增）

**→ 修正前，这两处的「保护 ACL」实际上都没有保护**
（继承 ACE 仍给 Users/Everyone 权限）。

**→ 这是一个影响**已提交代码**的真实缺陷，不是 H1 的新问题。**

### 1.5 修正

```rust
pub const PROTECTED_DACL_SECURITY_INFORMATION: u32 = 0x8000_0000;

let security_info = windows::Win32::Security::OBJECT_SECURITY_INFORMATION(
    DACL_SECURITY_INFORMATION.0 | PROTECTED_DACL_SECURITY_INFORMATION,
);
```

**验证：** `probe_self_acl` 重跑 → **继承 ACE 从 3 降到 0** ✅

---

## 二、★★★ codex 的做法 vs 我方的做法（一个重要差异）

### 2.1 codex：**创建时**就指定 SD

```rust
let security_attributes = SECURITY_ATTRIBUTES {
    lpSecurityDescriptor: security_descriptor,   // ← SDDL 解析出的 SD
    ...
};
CreateFileW(..., &security_attributes, CREATE_NEW, ...)   // ← 创建时就用这个 SD
```

**→ 文件一开始就只有 3 个 ACE，没有任何继承 ACE。**

### 2.2 我方：先创建，再改

```rust
CreateFileW(..., null, CREATE_NEW, ...)          // 先创建（继承父目录 ACL）
SetNamedSecurityInfoW(..., DACL | PROTECTED_DACL) // 再改（+ 移除继承）
```

**→ 结果相同（3 个 ACE、无继承），但多一步。**

**〔为什么不照抄 codex 的「创建时指定」〕**
因为 H1 要保护的 `.sandbox-bin/` 是**已存在的目录**（复制前就已建）——
目录无法「重新创建时指定 SD」。

**→ 对已存在的对象，必须在创建后用 `PROTECTED_DACL` 移除继承。**

**〔★ 两种做法各有适用场景〕**
| 场景 | 做法 |
|---|---|
| 新建**文件**（如 marker） | `SECURITY_ATTRIBUTES` 创建时指定（codex 的方式，更简洁） |
| 已存在的**目录**（如 `.sandbox-bin/`） | `DACL \| PROTECTED_DACL` 事后改（我方的方式） |

**→ 我方两种都能支持：`apply_protected_sddl` 用后者（通用）。**

---

## 三、★ ACL 接线的实现

```rust
pub fn protect_bin_dir(jlc_home: &Path, real_user_sid: &str) -> Result<bool, String> {
    let bin = sandbox_bin_dir(jlc_home);
    if !bin.is_dir() {
        return Ok(false);   // 目录还没建 → 无需设置
    }
    let sddl = crate::setup_marker::protected_sddl(real_user_sid);
    crate::acl_win::apply_protected_sddl(&bin, &sddl)?;
    Ok(true)
}

pub fn resolve_helper_protected(...) -> Result<HelperResolution, String> {
    let resolution = resolve_helper(runtime, source, jlc_home)?;
    match &resolution {
        HelperResolution::DirectSource { .. } => { /* Registered：不物化 → 不设 ACL */ }
        HelperResolution::Materialized { .. } => {
            protect_bin_dir(jlc_home, real_user_sid)?;   // ★ 失败必须上报
        }
    }
    Ok(resolution)
}
```

### 3.1 ★ 为什么目录 ACL 能保护**已复制进去的文件**

`.sandbox-bin/` 的保护 ACL 里的 ACE 带 `GA`（GENERIC_ALL）—— 但**关键是它们带继承标志**
（`icacls` 显示的 `(OI)(CI)`）。

**实测（probe_self_acl 设置后的输出）：**
```text
目录:              SYSTEM:(F)  BUILTIN\Administrators:(F)  NJHTR\NJHTR:(F)
（原本的文件）      同上（因为目录 ACL 带 OI/CI，会传播给子对象）
```

**→ 目录设了保护 ACL 后，**新建的文件自动继承** → 不需要单独设文件 ACL。**

**〔★ 但已存在的文件呢？〕**
实测：设置目录 ACL 后，`icacls` 显示该目录**及其中已有对象**都变成 3 个 ACE
（Windows 的 `SetNamedSecurityInfoW` 会对目录做递归传播）。

**→ 所以顺序很重要：先复制、再设目录 ACL → 已有文件也被保护。**

**有测试 `resolve_helper_protected_sets_acl_after_copy` 验证这个顺序。**

---

## 四、测试（32 个，新增 6 个）

| 新增测试 | 覆盖 |
|---|---|
| **`protect_bin_dir_removes_inherited_aces`** | ★★★★★ **继承 ACE 从 >0 降到 0** |
| `protect_bin_dir_returns_false_when_dir_absent` | 目录不存在 → `Ok(false)` |
| **`protect_bin_dir_rejects_invalid_sid`** | 非法 SID → `Err`（不静默） |
| **`resolve_helper_protected_sets_acl_after_copy`** | 物化 + 保护的原子动作 |
| `resolve_helper_protected_does_not_set_acl_for_registered` | Registered 不建目录 |
| **`registered_does_not_touch_existing_bin_dir`** | ★ Registered **不该碰**已有目录的 ACL |

### 4.1 ★★★ 最重要的测试

**`protect_bin_dir_removes_inherited_aces`：**

```rust
/* ① 设置前：应有继承 ACE */
let before = count_inherit_aces(&bin).unwrap();
assert!(before > 0, "前置条件：新建目录应有继承 ACE");

/* ② 设保护 ACL */
protect_bin_dir(&home, &sid).expect("应成功（实测无需提权）");

/* ③ 设置后：继承 ACE 必须为 0 */
let after = count_inherit_aces(&bin).unwrap();
assert_eq!(after, 0, "★★★★★ 继承 ACE 必须为 0（否则 D:P 没生效，物化无意义）");
```

**→ 这是对 A8 缺陷修正的回归保护。**

---

## 五、破坏验证（`break-test-h1acl.cjs`）

**6 个被抓到 + 无害改动通过 + 双文件完整性通过**

| # | 破坏 | 抓到者 |
|---|---|---|
| **①** | **★★★★★ A8 去掉 `PROTECTED_DACL`** | **2 个测试** |
| **②** | **protect_bin_dir 不真正设 ACL** | 3 个测试 |
| ③ | 目录不存在时仍返回 `Ok(true)` | `protect_bin_dir_returns_false_when_dir_absent` |
| **④** | **非法 SID 时静默成功** | `protect_bin_dir_rejects_invalid_sid` |
| **⑤** | **★★★★★ Registered 也设 ACL** | ✅ **补测试后抓到**（见 §5.1） |
| **⑥** | **`resolve_helper_protected` 忘了设 ACL** | `resolve_helper_protected_sets_acl_after_copy` |
| ⑦ | 只改注释 | ✅ 不误报 |

### 5.1 ★★★ 场景⑤暴露的缺口（已补）

**第一版抓不到。**

**〔缺口本质〕**
测试 `resolve_helper_protected_does_not_set_acl_for_registered` 只断言
「`.sandbox-bin/` 不存在」。
但破坏后（Registered 也调 `protect_bin_dir`）→ 目录不存在 → 返回 `Ok(false)` → **无副作用** → 测试仍通过。

**〔补的测试〕**
`registered_does_not_touch_existing_bin_dir`：
**预建 `.sandbox-bin/` 并让它保持「有继承 ACE」状态** →
- 正确实现：Registered 不碰它 → 继承 ACE 仍 > 0
- 破坏后：Registered 设了 ACL → 继承 ACE 变成 0

**→ 补完立即抓到。**

**〔★ 这个场景的真实意义〕**
Registered 运行时用的是**包内文件**（系统保护）。
若它去改 `.sandbox-bin/` 的 ACL → **多余且可能破坏其它运行时留下的状态**。

### 5.2 ★★ 破坏验证的一个特殊设计：双文件

**本轮同时破坏两个文件：**
- `helper_materialization.rs`（H1）
- `acl_win.rs`（A8）

**→ 脚本维护两份 backup，恢复时逐个校验完整性。**

---

## 六、构建产物检查

```text
[1] build --release    exit 0
[2] jlc-sandbox.exe (226 KB)
    ✅ 临时探针已删除
[3] --recon: exit=0, 612 字节
[4] lib 单测 563 passed
    no_reparse 集成 6 passed
    acl_mutex 集成 5 passed
[5] 系统完整性
    TEMP 含继承标记 (I): ✅
    TEMP 有 SYSTEM 权限: ✅
    TEMP 有 Administrators 权限: ✅
    探针目录无残留: ✅
    无残留 UAC 进程: ✅
```

**〔★ 第 5 项的 4 条检查〕**
本轮涉及真实 ACL 修改 → 每次产物检查确认：
1. TEMP 仍有继承标记
2. TEMP 仍有 SYSTEM 权限
3. TEMP 仍有 Administrators 权限
4. 探针目录无残留

**→ 这是 A8 曾损坏 TEMP 后的固化防护。**

---

## 七、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| **目标文件是否真的继承目录 ACL** | ⚠️ **本次用 icacls 观测到了**（目录 ACL 带 OI/CI → 文件不继承旧的宽松 ACE），但**没有用 `GetNamedSecurityInfoW` 精确验证每个 ACE** |
| **`SE_DACL_PROTECTED` 标志是否真的被设** | ⚠️ 通过「继承 ACE=0」间接推断，**没有直接读标志位** |
| **提权环境下行为是否相同** | ⚠️ 未测（提权后 owner 可能是 Administrators，SID 不同） |
| **`.sandbox-bin/` 在真实安装位置（非 TEMP）的行为** | ⚠️ 未测（测试都在 TEMP 下） |
| **并发设置 ACL** | ⚠️ 未测 |

### 7.1 ★★ 一个重要的诚实标注

**本项修正了 A8 的一个真实缺陷，但修正本身**没有在提权环境验证**。**

**〔为什么这重要〕**
真实安装时，`.sandbox-bin/` 在 `%LOCALAPPDATA%` 下（提权 helper 创建）。
提权创建的文件 owner 是 **Administrators**（不是用户）→
**非提权的后续调用可能无权改 ACL**。

**→ 这会影响「每次启动都检查物化新鲜度」的场景**（若 ACL 无法改，会报错）。

**→ 标 INCONCLUSIVE：提权创建的目录，非提权能否改其 ACL？**

### 7.2 ★ 一个可能的设计改进（未做）

**当前 `resolve_helper_protected` 每次都调 `protect_bin_dir`** →
若目录已受保护，重复设 ACL 是**幂等但浪费**。

**〔可以优化〕** 先检查目录是否已有继承 ACE → 若 0 则跳过。

**〔为什么没做〕**
- 检查也要一次 `GetNamedSecurityInfoW` 调用
- 幂等操作没有正确性风险
- **→ 保持简单，如实记录。**

---

## 八、★★★ H1 现在的真实状态

| 层次 | 状态 |
|---|---|
| **复制逻辑** | ✅ 完整（流式、临时文件在目标目录、新鲜度、清理） |
| **两种运行时策略** | ✅ 完整（Registered 不复制、Legacy 物化） |
| **ACL 保护** | ✅ **已接线**（目录 + 自动传播到文件） |
| **A8 的 PROTECTED_DACL 缺陷** | ✅ **已修正**（影响 I4 + H1 两处） |

**→ H1 现在**可以**声称「提供了 helper 的安全性」（在非提权场景下）。**

**→ 但提权场景未验证。**

---

## 九、下一步

**剩余 5 项：H2 / H3 / I6 / U1 / W3。**

**H2（command-runner 独立进程）/ H3（elevated runner IPC）是 helper 架构的核心。**
