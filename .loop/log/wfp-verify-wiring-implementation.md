# install_all 接入读回校验（第 80 项：完成 G9-verify 接线）

**日期**：阶段二第 80 项
**前置**：第 79 项实现了 `compare_filter_snapshot`（比对逻辑）但**未接入**
**目标**：把读回校验接入 `install_all`，让错误码**有使用点**

---

## 一、★★★★★ 接入设计

### 1.1 `WfpBackend` trait 增加 `read_back`

```rust
fn read_back(&mut self, spec: &FilterSpec)
    -> Result<FilterSnapshot, FilterVerifyError>
{
    /* 默认实现：返回 ApiFailed（不支持读回的后端不该被迫实现） */
    Err(FilterVerifyError::ApiFailed { key: spec.name.clone(), win32: 0 })
}
```

**〔★★★★ 为什么返回 `FilterSnapshot` 而不是原始 `FWPM_FILTER0`〕**
`FWPM_FILTER0` 含裸指针（`filterCondition` / `reserved`）→
**无法跨 FFI 边界安全传递**，也无法直接比较 →
后端负责**提取**成纯数据快照 → `install_all` 只做**纯比对**。

**〔★★★★★ → 这样 `install_all` 的校验逻辑完全可测（用 mock 后端）。〕**

**〔★★★ 为什么默认实现返回 `ApiFailed`〕**
不支持读回的后端（如未来的纯 mock）不该被迫实现 →
默认返回 `ApiFailed` → `install_all` 会**跳过校验**（而不是判安装成功）。

### 1.2 ★★★★★ 校验必须在 `commit` **之后**

**〔★★★★ 为什么〕**
事务提交前，过滤器**不在** WFP 引擎里 →
读回会失败（`NotFound`）→ **那是误报**。
**→ 只有 commit 之后读回才有意义。**

### 1.3 ★★★★★ 失败时**撤销已安装的**

```rust
if let Err(e) = compare_filter_snapshot(&spec.name, &expected, &actual) {
    let _ = backend.abort();
    return InstallOutcome { installed: 0, names: vec![], failure: Some(...) };
}
```

**〔★★★★ 为什么必须撤销〕**
若读回发现「动作写成了 `PERMIT`」→ 沙箱**完全没有网络限制** →
此时**假装安装成功**是最危险的（**虚假安全感**）→
**必须撤销并报失败**。

### 1.4 ★★★★★ `ApiFailed` → **跳过校验**，不算安装失败

```rust
if e.is_install_failure() {
    /* 四类「真的写错了」-> 撤销 + 报失败 */
    let _ = backend.abort();
    return InstallOutcome { installed: 0, ..., failure: Some(...) };
}
/* ApiFailed -> 跳过这一个 */
continue;
```

**〔★★★★ 为什么 `ApiFailed` 要跳过〕**
读回 API 失败可能是权限/引擎问题 → 环境问题 →
若判成安装失败 → 用户会**反复重试却找不到原因**。

**〔★★★★★ 但只对 `ApiFailed` 如此〕**
其它四类（`WrongAction` / `NotFound` / `ConditionCountMismatch` /
`ConditionMismatch`）都会走 `is_install_failure()` → **撤销 + 报失败**。

---

## 二、★★★★ `expected_snapshot` 纯函数

```rust
pub fn expected_snapshot(spec: &FilterSpec, account: &str) -> FilterSnapshot
```

**〔★★★★ 为什么是纯函数〕**
期望值完全由 `spec` 决定（不依赖运行时）→
抽成纯函数 → `install_all` 的校验逻辑可用 **mock 后端**完整测试。

**〔★★★★★ 关键：条件必须与 `build_conditions()` 一一对应〕**
若那边改了、这里没改 → 读回校验会报不一致 → **正好能发现遗漏**（这是好事）。

---

## 三、★★★★★ 本轮发现的**真实功能差异**

### 3.1 我方的 `ConditionSpec` 只有 `User` 一个变体

```rust
pub enum ConditionSpec {
    /// 按用户（SD 形式）匹配。
    User,
}
```

### 3.2 ★★★★★ codex 有**三个**变体

**〔源码证据（`wfp.rs:344-369`）〕**
```rust
ConditionSpec::User => ...              // FWPM_CONDITION_ALE_USER_ID
ConditionSpec::Protocol(protocol) => ... // FWPM_CONDITION_IP_PROTOCOL
ConditionSpec::RemotePort(port) => ...   // FWPM_CONDITION_IP_REMOTE_PORT
```

**〔★★★★★ 结论：我方**只能按用户**封禁，codex 能**按协议/端口**封禁 —— 这是真实能力差异。〕**

**〔★★★ 但这也是**有意的设计差异**〕**
我方 `DenyAll` 策略是「一条 block-all filter」→ 只按用户即可；
codex 的 12 条 block 是「封特定协议/端口」→ 需要那两种条件。

**→ 如实记录，不假装对等。**

---

## 四、测试（1,139 个，新增 7 个）

| 测试 | 覆盖 |
|---|---|
| `install_all_passes_when_read_back_matches` | 读回一致 → 成功 |
| **★★★★★ `install_all_fails_and_aborts_when_read_back_is_permit`** | **读回 PERMIT → 失败 + 撤销** |
| `install_all_fails_when_condition_count_differs` | 条件数不符 → 失败 + 撤销 |
| **★★★★★ `install_all_skips_verify_when_api_failed`** | **`ApiFailed` → 跳过而非失败** |
| `install_all_does_not_verify_when_no_filters` | 无 filter 不进校验 |
| `expected_snapshot_uses_block_and_user_condition` | **动作恒 BLOCK** + 用户条件 |
| `expected_snapshot_condition_count_matches_spec` | 条件数与 spec 一致 |

### 4.1 ★★★★★ 最关键的测试

```rust
let permit = FilterSnapshot {
    action_type: FWP_ACTION_PERMIT_VALUE,
    conditions: expected_snapshot(&specs[0], acc).conditions,
};

let mut be = MockWfp::new(Some(Ok(permit)));
let out = install_all(&mut be, &policy, acc);

assert!(!out.is_ok(), "★★★★★ 读回 PERMIT 必须判安装失败");
assert_eq!(out.installed, 0, "★★★★ 失败时不该报告已安装数");
assert_eq!(be.abort_calls, 1, "★★★★★ 失败时必须撤销已安装的");
```

**〔★★★★ 若这里「假装成功」→ 沙箱完全没有网络限制，但调用方以为装好了。〕**

---

## 五、破坏验证（`break-test-wfpw.cjs`）

| # | 破坏 | 预期 |
|---|---|---|
| **①** | **读回循环被跳过**（PERMIT 被接受） | 捕获 |
| **②** | **`ApiFailed` 当安装失败**（环境问题报成配置错误） | 捕获 |
| **③** | **校验失败不撤销**（残留已安装的 filter） | 捕获 |
| **④** | **`expected_snapshot` 用 PERMIT** | 捕获 |
| **⑤** | **失败时仍报 `installed: 99`** | 捕获 |
| ⑥ | 只改注释 | 不误报 |

---

## 六、★★★★★ `G9-verify` 的最终状态

| 项 | 状态 |
|---|---|
| `HelperWfpFilterVerifyFailed` 错误码 | ✅ 定义 |
| `compare_filter_snapshot` 比对逻辑 | ✅ 实现（第 79 项） |
| **接入 `install_all`** | ✅ **本项** |
| **错误码使用点** | ✅ **从 0 → 1** |
| **`FwpmFilterGetByKey0` 真实调用** | ❌ **未实现**（需提权） |
| **`FWPM_FILTER0` → `FilterSnapshot` 提取** | ❌ **未实现**（依赖真实读回） |

**〔★★★★ `G9-verify` 从「完全未实现」→「逻辑完整 + 已接线 + 真实读回未测」〕**

---

## 七、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| **★★★★★ 真实后端的 `read_back` 未实现** | ⚠️ 当前只有 trait 默认实现（返回 `ApiFailed`）→ 真实后端**未写** |
| **★★★ `FwpmFilterGetByKey0` 调用未实测** | ⚠️ **需提权** |
| **★★★ `FilterSnapshot` 提取未实现** | ⚠️ 需遍历 `FWPM_FILTER0.filterCondition` 数组 |

### 7.1 ★★★★★ 如实标注：**接线完成，但真实后端未写**

**〔做到〕**
- `WfpBackend::read_back`（trait + 默认实现）
- `expected_snapshot`（纯函数）
- `install_all` 的校验循环（撤销 + 分类处置）
- 7 个测试（含 mock 后端）+ 6 个破坏场景

**〔★★★★ 没做〕**
**真实后端（`RealWfpBackend` 或等价）的 `read_back` 实现** ——
需要 `FwpmFilterGetByKey0` + 遍历条件数组 → **需提权才能测**。

**〔★★★ 所以我方的 `read_back` 目前**总是**返回 `ApiFailed` →**
**`install_all` 会跳过校验** → **实际效果 = 没有校验**。

**〔★★★★★ 这是必须如实说明的：接线完成 ≠ 生效。〕**

---

## 八、下一步

**两个方向：**

| 优先级 | 项 | 说明 |
|---|---|---|
| 高 | **`SetErrorMode`** | codex 有小差异，**不需提权**，完全可测 |
| 中 | 真实后端 `read_back` | 需提权 |

**→ 下一步：`SetErrorMode`（不需环境能力，可完整验证）。**
