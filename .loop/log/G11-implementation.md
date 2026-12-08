# G11 实现日志：安装编排合并 + revoke 重大修正

**日期**：阶段二第 44 项
**来源缺口**：**G11**（W1 与 W3 安装编排未合并）+ 实施中发现 **revoke 无法撤销 DENY ACE**
**源码依据**：
- `codex-rs/windows-sandbox-rs/src/wfp.rs:84`（**`install_wfp_filters_for_account`**）
- `:85`（`Engine::open(INFINITE)`）
- `:86`（`engine.begin_transaction()`）
- `:87`（**`ensure_provider`**）
- `:88`（**`ensure_sublayer`**）
- `:90`（`UserMatchCondition::for_account(account)`）
- `:92-96`（循环：`delete_filter_if_present(spec.key)` → `add_filter(...)`）
- `:98`（`transaction.commit()`）
- `:102-124`（`remove_wfp_filters` —— 卸载顺序：filter → sublayer → provider）
- `acl.rs:1034`（`revoke_ace` —— **codex 用 `REVOKE_ACCESS`**）

---

## 一、★★★ G11 修的是什么

### 1.1 两个函数各缺一半

| 模块 | 有什么 | **缺什么** |
|---|---|---|
| **W1 `install_all`** | 真实 `FilterSpec`（条件/层/动作） | **不建 provider/sublayer** → `FwpmFilterAdd0` 可能失败 |
| **W3 `install_persistent`** | 正确依赖顺序（provider → sublayer → filter） | **`ensure_object(Filter, key)` 只接受 key** → 无法创建带条件的 filter |

### 1.2 合并方案

```rust
pub fn install_persistent(
    backend: &mut dyn PersistentBackend,
    specs: &[crate::wfp::FilterSpec],   // ★ 来自 W1
    account: &str,                      // ★ 来自 W1
) -> Result<InstallResult, String> {
    let flags = backend.open_engine(INSTALL_TXN_TIMEOUT_MS)?;
    check_session_is_persistent(flags)?;   // ★ 来自 W3
    backend.begin()?;

    backend.ensure_object(ObjectKind::Provider, PROVIDER_KEY)?;      // ★ W3 的顺序
    backend.ensure_object(ObjectKind::Sublayer, SUBLAYER_KEY)?;
    for spec in specs {
        backend.ensure_filter(spec, account, PROVIDER_KEY, SUBLAYER_KEY)?;  // ★ W1 的规格
    }

    backend.commit()?;
    ...
}
```

### 1.3 trait 扩展

```rust
fn ensure_filter(
    &mut self,
    spec: &crate::wfp::FilterSpec,   // ★ 完整规格，不是 key
    account: &str,
    provider_key: ObjectKey,
    sublayer_key: ObjectKey,
) -> Result<(), String>;
```

**〔★ 为什么是「先删再装」〕**
来源 codex `:93`：`delete_filter_if_present(spec.key)` → `add_filter(...)`。
**filter 的条件可能变了**（账号变了、策略变了）→ 只跳过会留下**旧条件**的 filter → 网络限制作用于错误的账号。

---

## 二、★★★★★ revoke 的重大发现与修正

### 2.1 发现过程

**〔起因〕** G13-read-write 的测试写了 deny ACE 后，目录**删不掉**（`remove_dir_all` → `os error 5`）。

**〔第一步探针〕** 写 deny ACE 后调 `revoke_deny_ace`：

```text
=== 写后 ===
Everyone:(DENY)(W,D,Rc,DC)
=== revoke_deny_ace 结果: true ===
=== 撤销后 ===
Everyone:(DENY)(W,D,Rc,DC)   ← 完全没变！
=== remove_dir_all: false (拒绝访问) ===
```

**→ 返回 `Ok` 但 ACE 没删 = 假成功。**

**〔第二步：列 DACL 看清结构〕**
```text
#0: type=1 flags=0x00 mask=0x00110116 sid=S-1-1-0   ← 显式 DENY，SID 完全匹配
#1: type=0 flags=0x13 mask=0x001F01FF sid=S-1-5-18
#2: type=0 flags=0x13 mask=0x001F01FF sid=S-1-5-32-544
#3: type=0 flags=0x13 mask=0x001F01FF sid=S-1-5-21-...
```

**〔第三步：测三种掩码〕**
```text
mask=0x00000000: AceCount 4 → 4
mask=0x00130156: AceCount 4 → 4
mask=0xFFFFFFFF: AceCount 4 → 4
```

**→ 任何掩码都删不掉 DENY ACE。**

**〔第四步：ALLOW vs DENY 对比〕**
```text
ALLOW 场景: AceCount 4 → 3   （可撤 ✅）
DENY  场景: AceCount 4 → 4   （不可撤 ❌）
```

### 2.2 ★★★★★ 结论

**`REVOKE_ACCESS` 只删 ALLOW ACE，不删 DENY ACE。**

**〔为什么〕**
`REVOKE_ACCESS` 的语义是「撤销该 SID 的**显式授权**」——
**授权 = ALLOW**。DENY 不是「授权」→ 不在撤销范围。

**→ 这是 Windows 的语义，不是 API 用法错误。**

### 2.3 ★★★ codex 为什么没暴露这个问题

**codex 的 D1 用 `CodexSandboxUsers` **组** → 删组 → ACE 变「未知 SID」→ 实际失效
→ **它不需要撤销 DENY ACE**。**

**〔我方为什么必须撤〕**
A8/D1 用 **capability SID** 与 **Everyone**（`S-1-1-0`）→
删账号/组**不会**让 ACE 失效 → **必须显式撤销**。

**→ 这是「照抄 codex 会引入缺陷」的典型案例。**

### 2.4 正确做法：`DeleteAce` 逐条删除

```rust
/* 复制 DACL（不能改系统返回的拷贝） */
let acl_size = unsafe { (*info.dacl).AclSize as usize };
let mut acl_buf = vec![0u8; acl_size];
copy_nonoverlapping(info.dacl as *const u8, acl_buf.as_mut_ptr(), acl_size);
let work_dacl = acl_buf.as_mut_ptr() as *mut ACL;

/* ★★★ 倒序扫描并删除（不区分 ALLOW/DENY） */
let mut idx = before_count;
while idx > 0 {
    idx -= 1;
    // 取 ACE、比较 SID、匹配 → DeleteAce(work_dacl, idx)
}

/* 一个都没删 → 不写回（避免继承传播） */
if removed == 0 { return Ok(()); }
```

**〔★★ 为什么必须倒序〕**
`DeleteAce` 删除后，后续 ACE 的索引**全部前移** →
正序删会跳过元素（删 index 0 后，原 index 1 变成 0，但循环已 +1）。
**→ 倒序删不受位移影响。**

### 2.5 ★★★ 保留的特例

**null DACL 不碰**（来源 codex `:1053`）：
null DACL 语义是「所有人完全访问」→
若替换成空 ACL → 变成「所有人拒绝」→ **完全反向**。

---

## 三、测试（794 个，新增 15 个）

### 3.1 WFP/G11（9 个新增）

| 测试 | 覆盖 |
|---|---|
| **`install_creates_provider_and_sublayer_before_filters`** | ★★★★★ 依赖顺序 |
| **`install_passes_full_specs_not_just_keys`** | ★★★★★ 规格真的传进来 |
| `install_passes_account_and_keys_to_backend` | ★★★ 三参数透传 |
| **`install_deletes_before_adding_each_filter`** | ★★★ 先删再装 |
| `install_rolls_back_when_provider_fails` | ★★★ abort |
| `install_rolls_back_when_sublayer_fails` | ★★★ abort |
| `install_rolls_back_when_filter_fails` | ★★★ abort |
| `install_with_empty_specs_still_creates_provider_and_sublayer` | ★★ 空策略 |
| `install_result_reports_spec_count` | ★ 返回值 |

### 3.2 ACL revoke（3 个新增，**真实执行系统调用**）

| 测试 | 覆盖 |
|---|---|
| **`revoke_now_removes_deny_ace_via_delete_ace`** | ★★★★★ DENY 可撤销 + 目录可删 |
| `revoke_is_idempotent_when_nothing_to_remove` | ★★★ 幂等 |
| **`revoke_removes_all_aces_for_sid`** | ★★★ allow + deny 都删 |

**〔★ 这些测试是真实执行的〕**
自建目录 → 我们是 owner → 有 `WRITE_DAC` → **不需要提权**。

### 3.3 诊断探针（3 个，保留为回归保护）

- `probe_dump_acl_after_deny`（列出 DACL 结构）
- `probe_set_entries_acl_revoke_masks`（三种掩码都是 4→4）
- `probe_revoke_works_for_allow_but_not_deny`（**ALLOW 可撤 / DENY 不可撤**）

**〔★ 为什么保留〕**
它们是「`REVOKE_ACCESS` 不删 DENY」这个结论的**可重跑证据**。
若将来有人改回 `REVOKE_ACCESS`，这些探针会立刻暴露。

---

## 四、破坏验证（`break-test-g11.cjs`）

| # | 破坏 | 结果 |
|---|---|---|
| **①** | **先建 filter 再建 sublayer（顺序颠倒）** | ✅ 6 个测试 |
| **②** | **不建 provider** | ✅ 5 个测试 |
| **③** | **filter 只传 key（丢掉规格）** | ✅ 2 个测试 |
| **④** | 失败不回滚 | ✅ 4 个测试 |
| **⑤** | **revoke 退回 REVOKE_ACCESS** | ✅ `revoke_now_removes_deny_ace` |
| ⑦ | 只改注释 | ✅ 不误报 |

### 4.1 ★★ 场景⑥ 被删除（编译错误不是有效捕获）

**我构造的破坏代码类型不对 → `E0308` → 产生的是「编译错误」而不是「测试失败」。**

**〔它的语义已被覆盖〕**
「空 specs 也要建 provider/sublayer」的断言在
`install_with_empty_specs_still_creates_provider_and_sublayer` 里；
而「不建 provider/sublayer」的破坏已被场景①② 覆盖。

---

## 五、★★★★★ 工程事故与教训

### 5.1 splice 定位错误（第二次同类事故）

**〔现象〕** `install_persistent` 替换后编译报 `unexpected closing delimiter`（524 行）。

**〔根因〕** 与 G13-read-write 完全相同的错误：
`install_persistent(` 的参数行后面才是 `) -> Result<...> {` →
**「大括号深度归零」在参数行就误判为函数结尾** → 只替换了 2 行 → 旧代码残留。

**〔修复〕** 先打印 521/522/523/556/557/558 行**确认边界**，再 `splice(523, 34)`。

**〔★ 这是第二次同类事故 → 必须形成规则〕**

> **规则：任何 `splice` 前必须打印边界行（前一行、首行、末行、后一行）并断言。**

**〔★ 更好的做法〕** 用「找函数签名行 + 找匹配的 `)` 后紧跟的 `{`」来定位函数体起点，
**不要用大括号深度计数**（因为参数列表里有 `{` 的情况很少，但签名行的 `(` 会让深度先减）。

### 5.2 核验脚本的两处误判（已修正）

**〔误判 1〕「Sublayer 先于 filter 循环」= ❌**

核验脚本用 `indexOf('ensure_filter')` ——
它先匹配到 **trait 定义** 里的 `fn ensure_filter(`（文件前部，行 432），
而不是**调用点** `backend.ensure_filter(`（行 502）。

**→ 改用完整的调用前缀 `backend.ensure_filter(` → ✅。**

**〔误判 2〕「不再用 REVOKE_ACCESS」= ❌**

扫全文会命中**另外两个合法场景**：
- A8 的测试辅助（验证 `SetEntriesInAclW` 的语义）
- 诊断探针（证明 ALLOW 可撤 / DENY 不可撤）

**→ 只检查 `write_revoke_ace` 函数体内 → ✅。**

**〔「核验脚本报错先怀疑脚本本身」的又一次应用。〕**

### 5.3 测试目录残留（真实原因）

**〔现象〕** `jlc-a8-deny-write-normal-*` 残留，`icacls` 显示带 `Everyone:(DENY)(W,D,Rc,DC)`。

**〔根因〕** `SetNamedSecurityInfoW` 对**自建目录不需要提权** →
真的写成功了 → 目录带 DENY DELETE → `remove_dir_all` 失败。

**〔修复〕** 测试里**先撤销 ACE 再删目录**。

**〔★ 这个发现本身很重要〕**
它证明 **D1/D2 的写入在本机是真实可执行的** ——
不是「只有逻辑层」，而是真的改了系统 ACL。

---

## 六、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| **★★★ `ensure_filter` 的真实实现（`WfpBackend` 侧）** | ⚠️ **未写** —— trait 已扩展，但真实的 `WinWfpBackend` 没有实现 `ensure_filter` |
| **★★★ `FwpmFilterAdd0` 在 provider 已建的前提下是否成功** | ⚠️ 未实测（需提权） |
| **★★ `install_persistent` 的端到端** | ⚠️ 未执行（需提权） |
| **★ 卸载顺序（filter → sublayer → provider）的真实行为** | ⚠️ W3 的 `remove_persistent` 已有测试，但未端到端 |

### 6.1 ★★★ 一个明确的新缺口

**`PersistentBackend::ensure_filter` 只有 Mock 实现，没有真实实现。**

**〔为什么〕**
真实实现需要调 `crate::wfp::add_filter`（已有）+ `delete_filter_by_key`（已有）→
但还缺：
- 引擎句柄的传递（trait 里没有 `engine: HANDLE` 参数）
- `UserMatchCondition` 的构造（W1 的 `for_account` 已有）

**→ 这是下一个明确动作（G14）。**

### 6.2 ★★ 一个必须说明的语义修正

**「撤销 DENY ACE」这个能力是**我方独有**的（codex 没有）。**

**〔为什么〕** codex 不需要（删组即可）。
**→ 但这不是「我们更好」，而是「我们的设计选择了必须自己负责」。**

**〔★ 代价〕** 我们必须维护 `DeleteAce` 这条路径，并保证倒序删除的正确性。

---

## 七、下一步

**剩余缺口（8 个 + 1 新增）：**
| # | 缺口 | 优先级 |
|---|---|---|
| **G14** | **`ensure_filter` 的真实实现**（需引擎句柄传递） | **高** ← 本项新增 |
| G3 | A7 状态文件未加保护 ACL | 中 |
| G5 | H1 提权场景 ACL | 中 |
| G6 | U1 `validate_current()` | 中 |
| G7 | U1 提权检测/安装锁/COM | 中 |
| G4 | S1 helper 签名校验 | 低 |
| G8 | S4 `COMPUTERNAME` 脱敏 | 低 |
| G9 | S4 错误码 24 vs 22 | 低 |
| G10 | H3 `wait_for_complete_frame` | 低 |

**~~G11~~ 本项已修复。**
