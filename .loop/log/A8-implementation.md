# A8 实现日志：ACL 授权的生命周期（standing / revocable）

**日期**：阶段二第 12 项（第 1 层第 4 项）
**设计文档**：`.loop/fusion/design/A8.md`
**源码依据**：
- `codex-rs/windows-sandbox-rs/src/acl.rs`（**1131 行**）
  - `acl.rs:776` `add_allow_ace`
  - `acl.rs:1034` `revoke_ace`
  - `acl.rs:842` `add_deny_write_ace`
  - `acl.rs:1022` `add_deny_read_ace`
- DSH `grant.ts:32`（`AclWriteGrant` 的 RAII 生命周期）

---

## 一、为什么需要区分 standing / revocable

一次沙箱会话会授多个 ACE（工作区、临时目录、null 设备）。会话结束时：

| 类型 | 处置 | 理由 |
|---|---|---|
| **常驻（standing）** | 保留 | 工作区本身；下次会话复用，避免反复写 DACL |
| **可撤销（revocable）** | 撤销 | 临时目录/本次专用；留着会泄漏 ACE |

**若不区分**：要么每次都全撤（性能差 + 抖动），要么全留（临时目录泄漏 ACE）。

---

## 二、★★★ 三处从源码读出的关键细节（全部照抄）

### 2.1 `add_allow_ace` 的快速路径（`acl.rs:794`）

```rust
// Already has write? Skip costly DACL rewrite.
if dacl_has_write_allow_for_sid(p_dacl, psid) {
    LocalFree(p_sd as HLOCAL);
    return Ok(false);
}
```

**→ 已有写权限时不写 DACL。** 否则每次会话都重写 → 慢 + 触发继承传播。

**有测试 `add_skips_write_when_already_granted` 断言 `write_allow_ace` **未被调用**。**

### 2.2 `revoke_ace` 的 null DACL 特例（`acl.rs:1053`）

```rust
// A null DACL has no ACE to revoke;
// replacing it with an empty ACL would deny access.
if p_dacl.is_null() { return Ok(()); }
```

**〔★★★ 这是语义反转陷阱〕**
- null DACL 的语义是「**所有人完全访问**」
- 若替换成空 ACL → 变成「**所有人拒绝**」
- → **完全反向**，会把整个目录锁死

**有测试 `dispose_on_null_dacl_skips_revoke` + 破坏场景①。**

### 2.3 ★★★ `revoke_ace` 的 AceCount 未变时不写回（`acl.rs:1086`）

```rust
// REVOKE_ACCESS only removes ACEs.
// An unchanged ACL must not propagate inheritance.
if (*p_new_dacl).AceCount == (*p_dacl).AceCount {
    return Ok(());
}
```

**〔为什么这是最容易被忽略、后果最大的陷阱〕**
若目标 SID 本来就没有 ACE → `REVOKE_ACCESS` 不改任何东西 → `AceCount` 相同。
此时若仍调用 `SetNamedSecurityInfoW` 写回 DACL：

**继承 ACE 会传播到所有子对象** → 意外修改大量子对象的 ACL。

**有测试 `revoke_with_unchanged_ace_count_skips_writeback` + 破坏场景②。**

---

## 三、★★ 一处 `codex` 的冗余代码（我方改进）

**`acl.rs:830`：**
```rust
if code3 == ERROR_SUCCESS {
    added = !dacl_has_write_allow_for_sid(p_dacl, psid);   // ← p_dacl 是**旧**的
}
```

**〔分析〕**
`p_dacl` 是 `GetNamedSecurityInfoW` 读到的**旧** DACL。
写完新 DACL 后再查旧 DACL，结果不会变。

**且若原来就有写权限 → 前面的快速路径已经 `return Ok(false)` → 走不到这里。**
**→ `added` 实际上恒为 `true`，这行是冗余的。**

**〔我方的处理〕**
不在写完之后再查旧 DACL，而是**由调用路径决定**：
```rust
pub fn grant_outcome(decision: GrantDecision) -> GrantOutcome {
    match decision {
        GrantDecision::SkipAlreadyGranted => GrantOutcome::AlreadyPresent,
        GrantDecision::WriteDacl | GrantDecision::NullDaclNeedsExplicitDacl => GrantOutcome::Added,
    }
}
```

**→ 语义相同，但更清晰，且不存在「查了错误 DACL」这个隐患。**

---

## 四、★★★ 生命周期核心：先记录再授予

```rust
/* ③ ★ 先记录（在授予之前） */
let record = GrantedPath { path, standing, added };
self.seen.insert(key);
if standing { self.standing.push(record); } else { self.revocable.push(record); }

/* ④ 授予 */
backend.write_allow_ace(path, &self.write_sid)?;
```

**〔为什么顺序必须是这样〕**

| 失败方向 | 后果 |
|---|---|
| **记录成功、授予失败** | 撤销时尝试撤销一个不存在的 ACE → `decide_revoke` 判 `SkipUnchangedAcl` → **无害** |
| **授予成功、记录失败** | 撤销时不知道有这个 ACE → **永久泄漏** |

**→ 让失败方向偏向「多记一次无害撤销」。**

**有测试 `add_records_before_granting`（让授予失败，检查路径仍在记录里）+ 破坏场景④。**

---

## 五、★★★ 「本来就有」的 ACE 不该撤销

```rust
/* 只撤销「本次真的加过」的 —— 若本来就有，不该撤（可能是别人的） */
if !g.added {
    continue;
}
```

**〔为什么〕**
若工作区本来就有 ACE（别人的授权、或上一次会话的 standing ACE），
本次撤销会**破坏别人的授权**。

**有测试 `dispose_skips_paths_that_were_already_present` + 破坏场景⑤。**

---

## 六、★★ 失败必须聚合

```rust
pub fn dispose(&mut self, backend: &mut dyn AclBackend) -> Vec<String>
```

**〔为什么不返回 `Result<(), String>`〕**
多个路径可能同时失败 → 必须让调用方看到**全部**。
DSH 用 `AggregateError`；我方用 `Vec<String>`。

**〔为什么撤销失败不阻断〕**
撤销失败意味着「临时 ACE 留下了」→ 安全性**降低但不破坏**。
若因此 panic/abort → 整个沙箱会话失败 → **更糟**。
**→ 记录 + 继续。**

**有测试 `dispose_aggregates_all_failures`（3 个路径，2 个失败）+ 破坏场景⑦。**

---

## 七、★★★ 接线：为什么 A8 必须自己校验（架构差异）

**DSH 的 `grantWrite` 假定路径已校验过** —— 它的调用方 `sandbox-local/index.ts` 做过校验。

**我方没有那个上游。**
→ `add()` 内部必须做完整检查，否则一个恶意路径会让我们改到不该改的 ACL。

**三项检查（组合已有模块）：**

| 顺序 | 检查 | 模块 | 为什么这个顺序 |
|---|---|---|---|
| ① | 文件系统根 | A10 `root_guard` | **最严重 + 最便宜**（纯词法） |
| ② | reparse point | A10 `no_reparse` | 会导致后续检查作用在**错误对象**上 |
| ③ | 所有者可信 | A11 `owner_check` | **最贵**（需查 ACL） |

**〔为什么不并行〕**
早失败更便宜，且诊断更清晰（只报第一个问题）。

**有测试 `precheck_exhaustive_combinations`（穷举 8 种组合）+ 破坏场景⑧。**

---

## 八、测试（29 个）

| 组 | 数量 | 覆盖 |
|---|---|---|
| 常量 | 2 | 与 codex 字面量一致 / RWX 掩码是三者并集 |
| grant 判定 | 3 | **已授权跳过** / 缺失需写 / null 需显式 DACL |
| **revoke 判定** | 4 | **null 跳过** / **AceCount 未变跳过** / 减少写回 / 增加仍写回 |
| add 生命周期 | 6 | 写 ACE / **跳过写** / **先记录再授予** / 去重 / 升级 standing / dispose 后拒绝 |
| dispose 生命周期 | 6 | 撤 revocable 留 standing / **不撤本来就有** / **null 跳过** / **聚合失败** / 幂等 / 清空 / 确定性顺序 |
| precheck | 5 | 根优先 / reparse 次之 / owner 再次 / 全通 / **穷举 8 组合** |
| paths | 2 | 两类都含 / 暴露 write_sid |

---

## 九、破坏验证（`break-test-a8.cjs`）

**8 场景全部断言失败 + 无害改动通过 + 文件完整性通过（首次即通过）**

| # | 破坏 | 抓到者 |
|---|---|---|
| ① | **null DACL 也撤销** | `dispose_on_null_dacl_skips_revoke` |
| ② | **AceCount 未变时写回** | `revoke_with_unchanged_ace_count_skips_writeback` |
| ③ | 去掉快速路径 | 3 个测试 |
| ④ | **先授予再记录** | `add_records_before_granting` |
| ⑤ | 撤销「本来就有」的 | `dispose_skips_paths_that_were_already_present` |
| ⑥ | 不保留 standing | `dispose_revokes_revocable_keeps_standing` |
| ⑦ | 失败不聚合 | `dispose_aggregates_all_failures` |
| ⑧ | precheck 顺序错 | 3 个测试 |
| ⑨ | 只改注释 | ✅ 不误报 |

**〔本项是少数「破坏验证首次即全绿」的项〕**
原因：A8 的逻辑全部是**纯函数 + trait 注入**，
每个安全属性都有直接对应的断言，没有「需要构造复杂场景才能观测」的陷阱。

---

## 十、构建产物检查

```text
[1] build --release    exit 0
[2] jlc-sandbox.exe (226 KB)
[3] --recon: exit=0, 612 字节
[4] lib 单测 261 passed
    no_reparse 集成 6 passed
    acl_mutex 集成 5 passed
```

---

## 十一、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| **真实 `SetNamedSecurityInfoW` 调用** | ⚠️ **未执行** —— `AclBackend` 是 trait，测试全用 mock |
| 继承 ACE 传播的实际范围 | 只照抄了 codex 的防御（AceCount 检查），未实测「不检查会传播多少子对象」 |
| `p_dacl` 空指针的真实判断 | 逻辑层有（`DaclState::Null`），但真实 `GetNamedSecurityInfoW` 何时返回 null DACL 未实测 |
| ACE 遍历（`dacl_has_write_allow_for_sid`） | ⚠️ **未实现** —— 只定义了 `DaclState` 抽象，真实遍历 ACE 链表需要额外代码 |
| A10/A11/A9 的真实接线 | ⚠️ **只做了 `combine_precheck` 纯逻辑**，真实调用 A10/A11 的函数未接 |

### 11.1 ★ 三个真实的实现缺口（明确记录）

1. **`dacl_has_write_allow_for_sid` 未实现** —— 需要遍历 `ACL` 的 ACE 链表、
   检查 `ACE_HEADER.AceType == ACCESS_ALLOWED_ACE_TYPE` 且 mask 含写位
2. **`AclBackend` 的真实实现未写** —— 需要 `GetNamedSecurityInfoW` /
   `SetEntriesInAclW` / `SetNamedSecurityInfoW` 的完整调用链
3. **A10/A11 的真实接线未做** —— 目前只有 `combine_precheck` 的组合逻辑

**〔为什么这些留到现在〕**
真实的 ACL 系统调用需要**提权 + 真实文件对象**，且会**修改系统**。
与 I1 的处理方式一致：**逻辑层完整实现并测试，系统调用层留到有明确授权时**。

**→ 目前 A8 的验证强度：**
- 逻辑层：29 个测试 + 破坏验证 8/8 ✅
- 系统调用层：**零行实现** ⚠️

**→ 不能声称 A8「已可用」。只能说「生命周期逻辑已实现并测试，系统调用未实现」。**
