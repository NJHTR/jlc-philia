# G1-partial 实现日志：Deny ACE 的持久化

**日期**：阶段二第 39 项
**来源缺口**：G1 实施时发现的 **G1-partial**
**源码依据**：`codex-rs/windows-sandbox-rs/src/acl.rs`（1171 行）
- `:842`（`add_deny_write_ace` → `add_deny_ace(path, psid, DenyAceKind::Write)`）
- `:846`（`DenyAceKind { Read, Write }`）
- `:853`（`mask()` —— **Write 掩码是 8 个位的复合**）
- `:869`（`already_present()` —— 幂等快速路径）
- `:877`（`deny_ace_already_present`）
- `:902`（`add_deny_ace` 主体）
- `:961`（**`DENY_ACCESS`**，不是 `SET_ACCESS`）
- `:962`（`CONTAINER_INHERIT_ACE | OBJECT_INHERIT_ACE`）
- `:978`（`acl_api_result(...).map(|()| true)` —— **只有真写入才返回 true**）
- `:410`（`dacl_has_write_deny_for_sid`）
- `:1022`（`add_deny_read_ace`）
- `:1034`（`revoke_ace`）

---

## 一、★★★ 修的是什么缺口

### 1.1 G1 只做了一半

**G1 那一轮把 **Allow**（D3，capability SID 授权）接进了 `GrantedPaths`。**

**但 **Deny**（D1，`DENY Everyone FILE_DELETE_CHILD`）走的是另一条路：**
`acl_win` 里的 `add_deny_write_ace` —— **完全不经过 `AclWriteGrant`**。

### 1.2 ★★★ 后果比「脏」严重得多

卸载后用户的工作区/父目录上仍留着：
```text
DENY Everyone FILE_DELETE_CHILD
```

**〔为什么这条比别的严重〕**
- 其他 ACE 的 SID 是 **capability SID** → 删账号/组后变成「未知 SID」→ 影响有限
- **这条的 SID 是 `Everyone`（`S-1-1-0`）→ 永远有效**

**→ 用户永久无法删除该目录的子项 = 真的删不掉自己的文件。**

**〔这就是为什么 G1-partial 是「用户可见的真实故障」，而不只是「留个脏 ACE」。〕**

---

## 二、★★★★★ 掩码为什么是 8 个位的复合

### 2.1 codex 的 `DenyAceKind::Write::mask()`（`:856-865`）

```rust
FILE_GENERIC_WRITE      (0x00120116)
| FILE_WRITE_DATA       (0x00000002)
| FILE_APPEND_DATA      (0x00000004)
| FILE_WRITE_EA         (0x00000010)
| FILE_WRITE_ATTRIBUTES (0x00000100)
| GENERIC_WRITE_MASK    (0x40000000)
| DELETE                (0x00010000)   ← ★ 删除权限
| FILE_DELETE_CHILD     (0x00000040)   ← ★ 删除子项权限
```

### 2.2 ★★★★★ 为什么不能只用 `FILE_GENERIC_WRITE`

**Windows 的删除权限来自 `DELETE` / `FILE_DELETE_CHILD`，
它们**不在** `FILE_GENERIC_WRITE` 里！**

**→ 只 deny `FILE_GENERIC_WRITE` → 用户仍能删文件 → **D1 完全失效**。**

**有测试 `delete_bits_are_not_in_generic_write` 专门证明这一点：**
```rust
assert_eq!(FILE_GENERIC_WRITE & DELETE, 0);
assert_eq!(FILE_GENERIC_WRITE & FILE_DELETE_CHILD, 0);
```

### 2.3 ★★ `DELETE` 与 `FILE_DELETE_CHILD` 是两件不同的事

| 位 | 含义 |
|---|---|
| `DELETE` | 删**这个对象本身** |
| `FILE_DELETE_CHILD` | 删**这个目录的子项** |

**→ 两者都要 deny。** 只 deny 一个 → 另一个方向仍能删。

### 2.4 破坏验证覆盖

| # | 破坏 | 结果 |
|---|---|---|
| **①** | Write 掩码去掉 `DELETE` | 被抓 |
| **②** | Write 掩码去掉 `FILE_DELETE_CHILD` | 被抓 |
| **③** | **Write 掩码简化成只有 `FILE_GENERIC_WRITE`** | 被抓 |

**→ 场景③ 是最典型的错误（看起来「合理」，实际完全失效）。**

---

## 三、★★★ `DENY_ACCESS` vs `SET_ACCESS`

**来源：codex `:961`（`explicit.grfAccessMode = DENY_ACCESS`）**

| 常量 | 值 | 语义 |
|---|---|---|
| `SET_ACCESS` | **2** | 设置 **allow** ACE |
| `DENY_ACCESS` | **3** | 设置 **deny** ACE |

**〔若用错〕得到的权限语义**完全相反**。**

**有测试 `deny_access_mode_differs_from_set_access` + 破坏场景④。**

---

## 四、★★★ 幂等：`already_present` 快速路径

**来源：codex `:949`**
```rust
let result = if kind.already_present(p_dacl, psid) {
    Ok(false)          // ← 不写 DACL，返回 false
} else {
    ... 写 DACL ... map(|()| true)
};
```

### 4.1 ★★★ 这个 `bool` 对持久化至关重要

| 返回 | 含义 | 持久化处置 |
|---|---|---|
| `true`（真的加了） | 是我们的 ACE | **必须写日志**（卸载要撤） |
| `false`（本来就有） | **可能是别人的** | **不能写日志**（否则撤别人的） |

**→ 与 G1 的 `GrantOutcome::Added` vs `AlreadyPresent` 完全同构。**

### 4.2 ★★ 「已存在时不写日志」为什么是安全的

**乍看有问题**：如果这个 Deny ACE 是我们上次加的，不写日志岂不是漏了？

**〔答案〕**
- 若它是**我们上次加的** → 持久日志里**已经有**这条记录（`record_grant` 幂等）
- 若它是**别人加的** → 日志里没有，**也是对的**

**〔★ 一个边缘情况（如实记录）〕**
若上次加了 ACE 但**写日志失败** → 重启后日志无记录 → 这次检测到「已存在」→ 不写日志 → **永久泄漏**。

**〔为什么不会发生〕**
本模块严格遵守「**先写日志再授予**」：
日志写失败 → `?` 提前返回 → **不会授予** → ACE 也不存在 → 边缘情况不成立。

**→ 前提是「先写日志再授予」被严格遵守（有测试 + 破坏场景⑦ 保护）。**

**有测试 `add_deny_does_not_persist_when_already_present` + 破坏场景⑤。**

---

## 五、★★★ 先写日志再授予（与 G1 一致的失败方向）

```rust
/* ② 先写持久日志 */
if let Some(home) = jlc_home {
    GrantedPaths::record_grant(home, path, sid, kind.grant_kind())?;
}

/* ③ 写 DACL（DENY_ACCESS） */
backend.write_deny_ace(path, sid, kind)?;
```

**〔为什么这个顺序〕**
- 日志写了但 DACL 失败 → 卸载时尝试撤销不存在的 ACE → **无害**
- DACL 写了但日志失败 → **永久泄漏**

**→ 让失败方向偏向「多记一次无害撤销」。**

**有测试 `add_deny_write_failure_is_reported`（断言日志仍在）+ 破坏场景⑦。**

---

## 六、★★ 撤销：`REVOKE_ACCESS` 不区分 kind

**来源：codex `:1034`（`revoke_ace`）**

**〔关键语义〕**
`REVOKE_ACCESS` 删掉该 SID 的**所有** ACE ——
**allow 与 deny 一起消失**。

**→ 持久日志里该路径的所有记录都该删（`remove_all_for_path`）。**

**有测试 `revoke_deny_forgets_all_records_for_path` + 破坏场景⑧。**

---

## 七、测试（20 个）

| 组 | 数量 | 覆盖 |
|---|---|---|
| **常量** | 2 | **`DENY_ACCESS`(3) ≠ `SET_ACCESS`(2)** / `ACCESS_DENIED_ACE_TYPE`(1) |
| **★★★★★ 掩码** | 6 | **含 DELETE + FILE_DELETE_CHILD** / **证明它们不在 GENERIC_WRITE 里** / 是 GENERIC_WRITE 超集 / **8 个位全有** / 读写掩码不同 / deny-read 不含 DELETE |
| DenyAceKind | 2 | 名字不同 / 都映射到 `GrantKind::Deny` |
| DenyOutcome | 3 | `from_already_present` / `did_add` / 解释不同 |
| **★★★★★ 添加+持久化** | 5 | **真的加了→写日志** / **已存在→不写日志** / 无日志仍工作 / **写失败时日志仍在** / 检测失败报错 |
| **★★ 撤销** | 1 | **撤后删该路径所有记录** |
| ★★★ D1 说明 | 1 | **必须说明「用户永久无法删除」** |

---

## 八、破坏验证（`break-test-g1p.cjs`）

**9 个破坏 + 无害改动 + 文件完整性**

| # | 破坏 | 说明 |
|---|---|---|
| **①** | Write 掩码去掉 `DELETE` | 删不掉对象本身 |
| **②** | Write 掩码去掉 `FILE_DELETE_CHILD` | 删不掉子项 |
| **③** | **Write 掩码简化成只有 `FILE_GENERIC_WRITE`** | **最典型的错误** |
| **④** | `DENY_ACCESS` 改成 `SET_ACCESS` | **权限语义反转** |
| **⑤** | 已存在也写日志 | **会误撤别人** |
| **⑥** | 真的加了但不写日志 | **卸载时漏撤** |
| **⑦** | 先写 DACL 再写日志 | **失败方向变危险** |
| **⑧** | 撤销后不删记录 | 下次误撤 |
| **⑨** | deny-read 掩码也含 `DELETE` | 读拒绝误伤删除 |
| ⑩ | 只改注释 | 不误报 |

---

## 九、★★★ 本轮的一个重要工程发现：破坏验证的中断残留

### 9.1 现象

**后台运行破坏验证时任务被中断 → `sandbox/src/deny_ace.rs` 残留了场景⑨ 的改动**：
```rust
Self::Read => FILE_GENERIC_READ | GENERIC_READ_MASK | DELETE,   // ← 破坏残留
```

**〔backup 还在，但没人恢复 → 源文件一直坏着。〕**

### 9.2 为什么原有的「启动时恢复」不够

原逻辑：脚本启动时检查 backup → 有就恢复。

**但如果**没有人再启动脚本**（任务丢了、会话断了），源文件就一直是坏的。**

### 9.3 ★★★ 加固（两项）

**① 中断标记（`.active` 文件）**
```js
function withFile(content, fn) {
  const MARKER = BACKUP + '.active';
  try {
    fs.writeFileSync(MARKER, SRC);   // 先标记
    fs.writeFileSync(SRC, content);  // 再破坏
    return fn();
  } finally {
    fs.writeFileSync(SRC, orig);     // 恢复
    fs.unlinkSync(MARKER);           // 清标记
  }
}
```

**② 独立的状态检查器 `check-breaktest-state.cjs`**
- 扫描所有 `.bt-backup-*` 与 `.active`
- **源文件与 backup 不一致 → 自动从 backup 恢复**
- 覆盖 32 个 backup → 源文件的映射表
- **任何构建前都可跑**

### 9.4 ★★★ 实测验证

**本轮实际用它恢复了被中断污染的 `deny_ace.rs`：**
```text
源文件字节: 29320
backup 字节: 29311
完全一致: ❌ 否
  行 127:
    源: "            Self::Read => FILE_GENERIC_READ | GENERIC_READ_MASK | DELETE,"
    备: "            Self::Read => FILE_GENERIC_READ | GENERIC_READ_MASK,"
```

**→ 恢复后校验全部正确。**

**〔这是继「panic=abort 导致 RAII 失效」之后的第二个「中断安全」问题。〕**

---

## 十、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| **★★★ `DenyAclBackend` 的真实实现** | ⚠️ **未写** —— 需接 `acl_win` 的 `GetSecurityInfo` / `SetEntriesInAclW` / `SetSecurityInfo` |
| **真实 `DENY_ACCESS` 写入** | ⚠️ 未执行（需提权） |
| **`dacl_has_write_deny_for_sid` 的真实调用** | ⚠️ 未执行 |
| **`REVOKE_ACCESS` 是否真的删掉 allow + deny 两者** | ⚠️ 来自 codex 语义，**我方未实测** |
| **`add_deny_read_ace`（D2 读隔离）的接线** | ⚠️ 只定义了 `DenyAceKind::Read`，未接持久化调用方 |

### 10.1 ★★ 与 G1 相同的模式

**本项与 G1 一样：逻辑层完整 + 系统调用层抽象，真实后端未写。**

**→ 如实标注：D1 的持久化**逻辑**已就绪，但**真正写入系统**仍需 `DenyAclBackend` 的真实实现（G13）。**

---

## 十一、下一步

**新增缺口 G13**：`DenyAclBackend` 的真实实现。

**剩余缺口清单（13 个）：**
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
| G12 | `RevokeBackend` 无真实实现 |
| **G13** | **`DenyAclBackend` 无真实实现** |
| G1-partial | ✅ **本项已修复** |
