# G12/G13 实现日志：真实 ACL 后端

**日期**：阶段二第 41 项
**来源缺口**：**G12**（`RevokeBackend` 无真实实现）+ **G13**（`DenyAclBackend` 无真实实现）
**源码依据**：`codex-rs/windows-sandbox-rs/src/acl.rs`（1171 行）
- `:410`（`dacl_has_write_deny_for_sid`）
- `:424-431`（deny_write_mask —— 8 个位的复合）
- `:438`（`AceType != ACCESS_DENIED_ACE_TYPE`）
- `:441`（跳过 `INHERIT_ONLY_ACE`）
- `:448`（`EqualSid(...) && (ace.Mask & deny_write_mask) != 0`）
- `:842`（`add_deny_write_ace`）
- `:902`（`add_deny_ace`）
- `:961`（`DENY_ACCESS`）
- `:978`（只有真写入才返回 `true`）
- `:1034`（`revoke_ace`）
- `:455`（`dacl_has_read_deny_for_sid`）

---

## 一、★★★ 修的是什么

**之前两个 ACL 后端只有 trait，没有真实实现：**
- `deny_ace::DenyAclBackend`（G13）
- `uninstall::RevokeBackend`（G12）

**〔后果〕**
G1（Allow 持久化）与 G1-partial（Deny 持久化）的**编排逻辑**都写好了，
但**无法真正执行** —— 卸载时撤不掉用户目录上的 ACE。

---

## 二、★★★★★ 补齐的三个系统调用能力

### 2.1 `dacl_has_write_deny_for_sid`（照 codex `:410`）

```rust
pub unsafe fn dacl_has_write_deny_for_sid(dacl: *mut ACL, sid: *mut c_void) -> bool
```

**四个过滤条件（与 allow 版对称但类型相反）：**

| # | 条件 | 来源 |
|---|---|---|
| ① | `AceType == ACCESS_DENIED_ACE_TYPE`（**1**，不是 allow 的 0） | `:438` |
| ② | 跳过 `INHERIT_ONLY_ACE` | `:441` |
| ③ | SID 位于 `ACE_HEADER + u32(Mask)` 之后 | `:446-447` |
| ④ | **掩码与 D1 掩码有交集** | `:448` |

**〔★★★ 为什么 ④ 必须用完整的 D1 掩码〕**
若只用 `FILE_GENERIC_WRITE` → **`DELETE` / `FILE_DELETE_CHILD` 的 deny 会被漏判** →
误以为「没有 deny」→ 重复添加 → DACL 膨胀。

**有测试 `dacl_detects_deny_with_only_delete_bit` +
`dacl_detects_deny_with_only_delete_child_bit` 专门证明这点。**

**破坏场景①（改成 `FILE_GENERIC_WRITE`）→ 进程异常被抓 ✅**

### 2.2 `write_ace_with`（Allow / Deny 共用内核）

**〔为什么抽出来〕**
`write_allow_ace` 与 `write_deny_ace` 的**结构完全相同**，只差三个参数：
- `grfAccessPermissions`（掩码）
- `grfAccessMode`（`SET_ACCESS` vs `DENY_ACCESS`）
- 幂等检测函数

**→ 抽出来避免两处逻辑漂移。**

### 2.3 `WinDenyBackend` / `WinRevokeBackend`

```rust
impl deny_ace::DenyAclBackend for WinDenyBackend { ... }
impl uninstall::RevokeBackend for WinRevokeBackend { ... }
```

**〔★ `RevokeBackend` 的关键契约〕**
路径不存在 → 返回 `REVOKE_PATH_MISSING` →
U1 的编排据此判为「**跳过**」而不是失败（用户可能已删了目录）。

**有测试 `win_revoke_backend_maps_missing_path`（真实执行，不需提权）**
+ 破坏场景⑦。

---

## 三、★★★★★ 一个实测推翻预期的重要发现

### 3.1 我原本的预期

**「只 deny `FILE_GENERIC_READ` 的 ACE」与「D1 的 write 掩码」无交集 →
`dacl_has_write_deny_for_sid` 应返回 `false`。**

### 3.2 实测结果：**返回 `true`**

```
FILE_GENERIC_READ  = 0x00120089
D1 write 掩码      = 0x00120156
交集               = 0x00120000
                     = READ_CONTROL(0x00020000) | SYNCHRONIZE(0x00100000)
```

**→ 任何 deny ACE 只要含 `STANDARD_RIGHTS`，就会与 write 掩码有交集。**

### 3.3 这是真实行为，不是我方 bug

**codex `:448` 用的是同样的交集判据：**
```rust
if EqualSid(sid_ptr, psid) != 0 && (ace.Mask & deny_write_mask) != 0
```

**→ codex 也有完全相同的「纯读 deny 被判为已有 write-deny」行为。**

### 3.4 ★★★ 后果（真实影响）

**若某路径上已有一个「纯读 deny」→ 我方（以及 codex）会认为「已有 write-deny」→
不再添加 D1 → 用户仍能删除文件 → D1 保护失效。**

### 3.5 为什么 codex 不受影响（**推断，非实测**）

**codex 的 D1 与 D2 分别作用在**不同路径**上：**
- D1 → 工作区**父目录**（不设 read deny）
- D2 → deny-read 的 glob 目标（不设 write deny）

**→ 两者不共存于同一路径 → 不会互相误判。**

**→ 这是推断，标 INCONCLUSIVE。**

### 3.6 ★★★ 本项的处理

**把这个发现固化成一个测试 + 一个纯数值根因测试：**

```rust
#[test]
fn pure_read_deny_is_indistinguishable_from_write_deny() {
    // 如实断言实测行为（返回 true），并记录为什么
}

#[test]
fn read_and_write_masks_overlap_only_in_standard_rights() {
    // 纯数值：交集必须恰好是 0x00120000
    // 且 DELETE / FILE_DELETE_CHILD 不重叠
}
```

**〔★ 这是「实测推翻假设」后的正确处理：断言事实，而不是假装它符合预期。〕**

### 3.7 ★★ 这与 A8-corr 那一轮是同一根因

**A8-corr 发现：`FILE_GENERIC_READ & FILE_GENERIC_WRITE = 0x00120000` 非零。**
**本项发现：`READ_MASK & WRITE_DENY_MASK = 0x00120000` 非零。**

**→ 同一个「STANDARD_RIGHTS 共享」根因的第二次显现。**

---

## 四、测试（新增 12 个，总计 764）

| 组 | 覆盖 |
|---|---|
| **★★★★★ deny 检测（真实可执行）** | 检测到 deny / 不算 allow / **只 DELETE** / **只 FILE_DELETE_CHILD** / inherit-only 不算 / 别的 SID 不算 / null 不崩 |
| **★★★★★ 实测发现** | **纯读 deny 被判为已有 write-deny**（记录事实） |
| **★★★ 根因固化** | 掩码交集恰好 `0x00120000`；DELETE/FILE_DELETE_CHILD 不重叠 |
| **★★ 真实后端** | `has_deny_ace` 真实读 DACL（不需提权）/ Read kind 明确报错 / `revoke_path` 映射缺失路径 / 两个后端零成本构造 |

**〔★ 真正可执行的部分〕**
- `dacl_has_write_deny_for_sid` 的全部测试（用 `MemDacl` 内存 DACL 构造）
- `has_deny_ace` 读真实目录 DACL
- `revoke_path` 的路径存在性检查

---

## 五、破坏验证（`break-test-g12.cjs`）

| # | 破坏 | 期望 |
|---|---|---|
| **①** | deny 检测只用 `FILE_GENERIC_WRITE` | 被抓 |
| **②** | 不区分 ACE 类型 | 被抓 |
| **③** | 不跳过 inherit-only | 被抓 |
| **④** | SID 不精确匹配 | 被抓 |
| **⑤** | `DENY_ACCESS` → `SET_ACCESS` | **符合预期不可观测** |
| **⑥** | 幂等失效 | **符合预期不可观测** |
| **⑦** | `RevokeBackend` 不映射缺失路径 | 被抓 |
| **⑧** | Read kind 静默返回 `Ok(false)` | 被抓 |
| ⑨ | 只改注释 | 不误报 |

### 5.1 ★★ ⑤⑥ 为什么不可观测（如实记录）

**两者都在**真实 DACL 写入路径**上（`write_deny_ace` / 幂等检查）→ 需提权。**

**〔但前提已覆盖〕**
- `DENY_ACCESS = 3` 常量有测试断言（含「≠ `SET_ACCESS`」）
- 幂等的**判定函数** `dacl_has_write_deny_for_sid` 有 7 个真实测试
- g1p 那一轮的破坏场景④ 验证了「改常量会被抓到」

**→ 如实标注：这一层无法验证「常量是否真的被传进 `EXPLICIT_ACCESS_W`」。**

---

## 六、★★★ 本轮的两个工程事故（都已修复）

### 6.1 又一次破坏验证中断残留

**现象**：后台任务被中断 → `sandbox/src/acl_win.rs` 残留了场景⑦ 的破坏：
```rust
/* 破坏：不检查存在性 */     // ← path.exists() 检查被删
```

**〔★ 这次检查器**没能自动恢复**〕**
因为我的映射表**漏了 `.bt-backup-g12`** → 检查器报「未在映射表里 → 需人工确认」。

**〔修复两处〕**
1. 手动比对 + 从 backup 恢复（字节 77738 → 77809）
2. **补映射**：`.bt-backup-g12` → `acl_win.rs`，`.bt-backup-g1p` → `deny_ace.rs`

**〔教训〕检查器的映射表必须与新破坏脚本同步更新 —— 否则它的价值归零。**

### 6.2 锚点手写反复出错（三次）

**问题：⑥⑦⑧ 的锚点手写不匹配** —— 因为要精确匹配缩进 + 全角字符 + 注释内容。

**〔修复〕发明 `sliceLines(from, to)` 辅助：**
```js
function sliceLines(from, to) {
  const srcLines = orig.split('\n');
  return srcLines.slice(from - 1, to).join('\n');
}
```
**→ 用**行号**从源码里取精确文本作锚点，彻底不手写。**

**〔★ 局限（已在注释里写明）〕**
行号会随代码改动漂移 → 只在当前版本有效；
drift 时 scenario 会报「锚点不匹配」（**失败可见，不会静默错**）。

---

## 七、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| **★★★ `write_deny_ace` 的真实 DACL 写入** | ⚠️ **未执行**（需提权） |
| **★★★ 幂等快速路径是否真的短路** | ⚠️ 同上 |
| **`DENY_ACCESS` 是否真的被传进 `EXPLICIT_ACCESS_W`** | ⚠️ 同上 |
| **★★ `DenyAceKind::Read`（D2 读隔离）** | ⚠️ **明确未实现**（检测与写入都返回 Err） |
| **「纯读 deny 被判为 write-deny」的实际影响** | ⚠️ 推断 codex 因 D1/D2 作用于不同路径而不受影响，**未实测** |
| **`REVOKE_ACCESS` 是否真的同时删掉 allow + deny** | ⚠️ 来自 codex 语义，未实测 |

### 7.1 ★★ 一个明确的功能缺口

**`DenyAceKind::Read`（D2 读隔离）的检测与写入都未实现。**

**〔为什么〕**
codex 有 `dacl_has_read_deny_for_sid`（`:455`）与 `add_deny_read_ace`（`:1022`），
走 `dacl_has_deny_mask`（`:468`）这个更一般的实现（含 `MapGenericMask`）。

**〔我方处置〕**
**明确返回 `Err("未实现")`** —— 而不是静默当成 Write。
**有测试 `win_deny_backend_rejects_read_kind` + 破坏场景⑧。**

**〔→ 这是「诚实的不实现」而不是「假装实现」。〕**

---

## 八、下一步

**剩余缺口（9 个）：**
| # | 缺口 |
|---|---|
| G3 | A7 状态文件未加保护 ACL / 未用 no-reparse / 未接路径互斥 |
| G4 | S1 helper 签名校验 |
| G5 | H1 提权场景 ACL 未验证 |
| G6 | U1 `validate_current()` |
| G7 | U1 提权检测 / 安装锁 / COM 初始化 |
| G8 | S4 `COMPUTERNAME` 脱敏 |
| G9 | S4 错误码 24 vs 22 |
| G10 | H3 `wait_for_complete_frame` |
| G11 | W1 与 W3 安装编排未合并 |

**~~G12~~ / ~~G13~~ / ~~G1-partial~~ 已在本项与上一项修复。**
