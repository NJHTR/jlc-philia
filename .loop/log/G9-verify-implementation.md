# WFP 读回校验实现（第 79 项）

**日期**：阶段二第 79 项
**来源缺口**：**`G9-verify`** —— `HelperWfpFilterVerifyFailed` 无使用点（WFP 过滤器装好后没有读回校验）
**源码依据**：
- **codex `setup_provisioning/firewall.rs:403-421`**（真正的读回校验）
- codex `setup_error.rs:72` / `:112`（错误码定义）
- 我方 `wfp.rs`（安装能力已完整，缺读回）

---

## 一、★★★★★ 本轮纠正了**两个此前错误的结论**

### 1.1 错误一：API 认错

**〔我此前记录的〕**
> 「需实现 WFP 读回校验：`FwpmFilterGetByKey0` + 比对条件」

**〔★★★★★ 实测核实〕**
- 在整个 codex 里搜 `FwpmFilterGetByKey0` / `FwpmFilterGet` → **未找到**
- codex 的 `wfp.rs`（452 行）**没有任何读回校验**
- 真正的读回校验在 **`setup_provisioning/firewall.rs:403-421`**

**〔★★★ 结论：我此前把「我的推断」当成了「codex 的做法」→ 违反「不猜测」原则 → 已纠正〕**

### 1.2 错误二：API 类型认错

**〔codex 用的是 **COM 防火墙 API**，不是 WFP〕**

```rust
// codex firewall.rs:403-421
// Read-back verification: ensure we actually wrote the expected SID scope.
let actual = rule.LocalUserAuthorizedList()?;        // ★ COM: INetFwRule3
let actual_str = actual.to_string();
if !actual_str.contains(spec.offline_sid) {          // ★ 比对 SID 包含
    return Err(SetupFailure::new(
        SetupErrorCode::HelperFirewallRuleVerifyFailed,
        format!("offline firewall rule user scope mismatch: expected SID {}, got {actual_str}", ...),
    ));
}
```

**〔★★★★ 关键差异〕**
- **codex**：COM `INetFwRule3.LocalUserAuthorizedList()` → 比对 **SID 字符串包含**
- **我方**：WFP（`FwpmFilterAdd0`）→ **没有**等价的 COM 读回

**〔★★★ → 我方不能用 codex 的方式，必须在 **WFP 层**做读回 —— 这是**超出 codex** 的做法。〕**

---

## 二、★★★★★ 实现设计

### 2.1 API 选择

**〔`FwpmFilterGetByKey0`（windows crate 0.58）〕**
```rust
pub unsafe fn FwpmFilterGetByKey0<P0>(
    enginehandle: P0,
    key: *const GUID,
    filter: *mut *mut FWPM_FILTER0,
) -> u32
```

**〔★★★ 返回 `FWPM_FILTER0`，含 `action` / `numFilterConditions` / `filterCondition`〕**

### 2.2 ★★★★★ 关键设计：比对逻辑抽成**纯函数**

**〔问题〕** 真正的读回需要 `FwpmFilterGetByKey0` → **需要提权** → 当前环境无法执行 →
若把比对逻辑写在 Win32 调用旁边 → **永远测不到**。

**〔★★★★ 解法（本项目第 5 次用这个模式）〕**
抽出 `compare_filter_snapshot(key, expected, actual)` —— **纯逻辑**，
用 `FilterSnapshot`（纯数据）比对 → **完全可测**。

```rust
pub struct FilterSnapshot {
    pub action_type: u32,
    pub conditions: Vec<ConditionSnapshot>,
}
pub struct ConditionSnapshot {
    pub field_key: String,
    pub match_type: u32,
    pub value: String,
}
```

**〔★★ 为什么用快照而不是直接比对 `FWPM_FILTER0`〕**
`FWPM_FILTER0` 含指针（`filterCondition` / `reserved`）→ **无法直接比较** →
只抽**安全相关**字段（动作 + 条件数 + 条件内容）。

### 2.3 ★★★★★ 比对的三条规则

| # | 规则 | 失败错误 |
|---|---|---|
| **①** | **动作必须一致** | `WrongAction` |
| **②** | **条件数必须一致** | `ConditionCountMismatch` |
| **③** | **条件内容必须一致（顺序无关）** | `ConditionMismatch` |

**〔★★★★★ 规则 ① 是本校验存在的**唯一理由**〕**
若过滤器被写成 **PERMIT**（放行）→ 沙箱**完全没有网络限制** →
但「安装 API 返回成功」→ 调用方以为装好了 → **虚假安全感**。

**〔★★★★ 规则 ③ 为什么顺序无关〕**
WFP 读回的条件顺序**不一定**与添加时一致 →
若按顺序比对 → **误报不一致** → 把正确的安装判成失败。
**→ 先排序再比对。**

### 2.4 ★★★★ 错误分类：安装失败 vs 环境问题

```rust
pub fn is_install_failure(&self) -> bool {
    !matches!(self, Self::ApiFailed { .. })
}
```

**〔★★★★ 为什么 `ApiFailed` 不算安装失败〕**
读回 API 失败可能是**权限/引擎问题** → 环境问题 →
若报成「安装失败」→ 用户会以为配置问题 → **反复重试** → 但实际是权限问题。

---

## 三、测试（1,132 个，新增 11 个）

| 测试 | 覆盖 |
|---|---|
| **`wfp_action_constants_are_correct`** | ★★★★★ **`0x1001`/`0x1002` 精确** |
| `verify_passes_when_snapshot_matches` | 完全一致 → Ok |
| **★★★★★ `verify_rejects_permit_instead_of_block`** | **读回 PERMIT → 拒绝** |
| `verify_rejects_condition_count_mismatch` | 条件数不符 |
| `verify_rejects_condition_value_mismatch` | 值不符 |
| `verify_rejects_match_type_mismatch` | 匹配类型不符 |
| **★★★★★ `verify_is_order_insensitive`** | **顺序无关** |
| `verify_accepts_zero_conditions` | 无条件过滤器 |
| **★★★★ `verify_error_classifies_install_failure_vs_environment`** | **`ApiFailed` 不算安装失败** |
| `verify_error_explanations_are_distinct` | 五类可区分 |
| `verify_display_matches_explain` | Display 一致 |

### 3.1 ★★★★★ 最关键的测试

```rust
let e = snap(FWP_ACTION_BLOCK_VALUE, vec![("proto", 0, "6")]);
let a = snap(FWP_ACTION_PERMIT_VALUE, vec![("proto", 0, "6")]);

match compare_filter_snapshot("k", &e, &a) {
    Err(FilterVerifyError::WrongAction { key, actual }) => {
        assert_eq!(actual, FWP_ACTION_PERMIT_VALUE);
    }
    other => panic!("★★★★★ 读回 PERMIT 必须拒绝，实际 {other:?}"),
}
```

---

## 四、破坏验证（`break-test-wfpv.cjs`）

| # | 破坏 | 预期 |
|---|---|---|
| **①** | **动作检查移除**（PERMIT 被接受 → 虚假安全感） | 捕获 |
| **②** | **条件数检查移除** | 捕获 |
| **③** | **顺序敏感比对**（正确安装被判成失败） | 捕获 |
| **④** | **值检查移除** | 捕获 |
| **⑤** | **匹配类型检查移除** | 捕获 |
| **⑥** | **`FWP_ACTION_BLOCK` 常量错** | 捕获 |
| **⑦** | **`is_install_failure` 取反**（`ApiFailed` 当安装失败） | 捕获 |
| ⑧ | 只改注释 | 不误报 |

---

## 五、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| **★★★★★ `FwpmFilterGetByKey0` 调用未实测** | ⚠️ **需提权**（`NotElevated`）→ 只验证了**比对逻辑**，未验证**读回调用** |
| **★★★ 快照提取未实现** | ⚠️ 从 `FWPM_FILTER0` 提取 `FilterSnapshot` 需要遍历 `filterCondition` 数组 → **未实现**（依赖真实读回） |
| **★★ codex 的 COM 读回未对等** | ⚠️ codex 验 `LocalUserAuthorizedList`（COM），我方验 WFP 条件 → **机制不同** |

### 5.1 ★★★★★ 如实标注：**只完成了一半**

**〔做到〕** 比对逻辑（`compare_filter_snapshot`）+ 错误类型 + 11 个测试 + 8 个破坏场景 → **全部通过**。

**〔★★★★ 没做〕**
1. **`FwpmFilterGetByKey0` 的真实调用**（需提权，无法测）
2. **`FWPM_FILTER0` → `FilterSnapshot` 的提取**（依赖真实读回）

**〔★★★ 为什么不一起做〕**
若写了真实调用但**无法执行** → 那段代码**没有任何验证** →
违反「每步都要破坏验证」的约束 → **宁可不写**。

**〔★★★★ 这是一个有意识的取舍 —— 与 `G9-verify` 的原始判断一致。〕**

---

## 六、★★★★★ 对比 codex 的结论（修正后）

| 维度 | codex | 我方（本轮后） |
|---|---|---|
| **读回校验（COM 层）** | ✅ `LocalUserAuthorizedList` + SID 比对 | ❌ **不适用**（我方不用 COM） |
| **读回校验（WFP 层）** | ❌ **无** | ✅ **比对逻辑已实现**（调用未测） |
| **错误码定义** | ✅ `HelperFirewallRuleVerifyFailed` | ✅ `HelperWfpFilterVerifyFailed` |
| **错误码使用点** | ✅ `firewall.rs:406` / `:413` | ⚠️ **仍无使用点**（`compare_filter_snapshot` 未接入 `install_all`） |

**〔★★★★★ 修正后结论〕**
- 我方的错误码**已有实现**（比对逻辑），但**仍未接线到 `install_all`**
- **`G9-verify` 从「完全未实现」→「逻辑已实现，接线待做」**

**→ 下一轮：把 `compare_filter_snapshot` 接入 `install_all`。**

---

## 七、下一步

| 优先级 | 项 | 理由 |
|---|---|---|
| **高** | **把 `compare_filter_snapshot` 接入 `install_all`** | 完成 `G9-verify` 的接线 |
| 中 | `SetErrorMode`（codex 有小差异） | 小改动 |

**→ 下一步：接线 `install_all`。**
