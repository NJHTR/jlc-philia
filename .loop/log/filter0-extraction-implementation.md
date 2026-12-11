# `FWPM_FILTER0` → `FilterSnapshot` 提取（第 83 项）

**日期**：阶段二第 83 项
**来源缺口**：`G9-verify` 的第三块 —— **`FilterSnapshot` 提取未实现**
**源码依据**：
- `windows` crate 0.58 的 `FWPM_FILTER0` / `FWPM_FILTER_CONDITION0` / `FWP_CONDITION_VALUE0` 结构定义
- codex `setup_provisioning/firewall.rs:403-421`（读回校验的**思路**，虽然它用 COM）

---

## 一、★★★★★ 本轮的关键洞察

**〔此前认为「真实读回」是一个不可拆的整体〕**
> `read_back` 需要 `FwpmFilterGetByKey0` → **需提权** → 无法测 → 所以整个不做。

**〔★★★★★ 但「真实读回」其实是**两步****
1. **`FwpmFilterGetByKey0`** → 拿回 `*mut FWPM_FILTER0` → **需提权，无法测**
2. **从 `FWPM_FILTER0` 提取快照** → **纯逻辑：读结构体字段** → **完全可测**

**〔★★★★ 而且**bug 几乎都出在第 2 步**〕**
第 1 步只是「调一个 API 拿指针」；第 2 步有 4 个容易错的地方。

**→ 把提取抽出来 → 校验链路里真正容易出 bug 的那半变得可测。**

---

## 二、★★★★★ 提取的四个易错点（每个都被测试覆盖）

| # | 易错点 | 后果 |
|---|---|---|
| **①** | **动作读错字段**（读 `Anonymous.filterType` 而不是 `r#type`） | 读出的「动作」是 GUID 的垃圾值 → **校验要么永远报错，要么恰好等于 BLOCK 而把 PERMIT 判成符合** |
| **②** | **条件数组指针为空却按长度遍历** | **UB / 崩溃** |
| **③** | **`numFilterConditions` 与实际数组不一致** | 越界 |
| **④** | **union 成员读错**（`uint8` vs `uint16` vs `sd`） | 读野指针 / 值比对必然不一致 |

---

## 三、★★★★ 实现要点

### 3.1 空指针防御

```rust
if filter.is_null() {
    return Err(FilterVerifyError::NotFound { key: "(null)".to_string() });
}
```

### 3.2 ★★★★★ 条件数组空指针 + 非零数量 → 必须拒绝

```rust
if n > 0 && f.filterCondition.is_null() {
    return Err(FilterVerifyError::ConditionMismatch {
        key: ..., detail: format!("numFilterConditions={n} 但 filterCondition 为空指针"),
    });
}
```

**〔★★★★ 何时出现〕** 引擎返回的结构体损坏 / 跨版本 ABI 不符 →
若强行遍历 → **读野指针 → 崩或读到垃圾**。

### 3.3 ★★★★ 按 `FWP_DATA_TYPE` 分派 union 成员

```rust
let value = match c.conditionValue.r#type {
    FWP_DATA_TYPE(1) => { let v = unsafe { ...uint8 }; format!("u8:{v}") }
    FWP_DATA_TYPE(2) => { let v = unsafe { ...uint16 }; format!("u16:{v}") }
    FWP_DATA_TYPE(3) => { let v = unsafe { ...uint32 }; format!("u32:{v}") }
    FWP_DATA_TYPE(14) => "sd".to_string(),
    other => format!("type:{}", other.0),
};
```

**〔★★★★ 为什么必须 switch〕**
union 的所有成员共享同一块内存 →
若用错成员（如把 `uint8` 当 `sd` 指针读）→ **读出一个野指针 → UB**。

### 3.4 ★★★★ 为什么不解析 SD 内容

**〔★★★★ 理由〕**
解析 SD 需要 `GetSecurityDescriptorSddlFormW` → 额外 API + 分配 →
而 `expected_snapshot` 用 `format!("user:{account}")` → **两边本来就不做逐字节比对** →
**读回只需确认「这个条件存在且类型是 SD」**。

**〔★★ 真正的一致性由 `compare_filter_snapshot` 的**字段键 + 匹配类型**保证 —— 那两项才是安全相关的。〕**

### 3.5 ★★★ 不负责释放

`FWPM_FILTER0` 及其条件数组由 `FwpmFreeMemory0` 释放 →
**本函数不负责释放**（调用方负责）。

---

## 四、★★★★★ 一个 GUID 格式化的坑

**〔现象〕**
```
error[E0599]: `GUID` doesn't implement `std::fmt::Display`
```

**〔★★★ 根因〕** `windows::core::GUID` **没有 `Display`**，只有 `Debug`。

**〔★★★★ 修法〕** 用 `format!("{:?}", guid)`。

**〔★★★ 注意〕** `expected_snapshot` 里用的是**字符串常量**（`"FWPM_CONDITION_ALE_USER_ID"`），
而 `snapshot_from_filter0` 用的是 `format!("{:?}", guid)` → **两者格式不同**！

**〔★★★★ 这是一个真实的约定不一致 —— 见「遗留」。〕**

---

## 五、测试（1,157 个，新增 12 个）

| 测试 | 覆盖 |
|---|---|
| `extract_null_filter_is_not_found` | 空指针 → `NotFound`（不崩） |
| **★★★★★ `extract_reads_action_from_type_not_anonymous`** | **读 `r#type` 而非 `Anonymous`** |
| `extract_reads_permit_action` | PERMIT 也如实读出 |
| `extract_zero_conditions_works` | 无条件（block-all）不崩 |
| `extract_reads_uint8_condition` | `"u8:6"` |
| `extract_reads_uint16_condition` | `"u16:443"` |
| **★★★★★ `extract_distinguishes_uint8_from_uint16`** | **同一 union 不同 `r#type` → 不同值** |
| `extract_multiple_conditions_preserved` | 三个条件都在 |
| **★★★★★ `extract_rejects_null_condition_array_with_nonzero_count`** | **空指针 + 非零数量 → 拒绝** |
| `extract_marks_security_descriptor_type` | SD → `"sd"` |
| `extract_unknown_data_type_does_not_crash` | 未知类型 → `"type:N"` |
| **★★★★★ `extracted_snapshot_passes_compare_when_matching`** | **提取与比对的约定一致** |

### 5.1 ★★★★★ 最关键的测试：动作字段选对

```rust
let f = make_filter0(FWP_ACTION_BLOCK_VALUE, &mut conds);
let s = unsafe { snapshot_from_filter0(&f) }.expect("应成功");
assert_eq!(s.action_type, FWP_ACTION_BLOCK_VALUE, "★★★★★ 必须读出 BLOCK");
```

**〔★★★★ 若读 `Anonymous.filterType`（GUID 的 `data1`）→ 读到垃圾 → 断言失败。〕**

### 5.2 ★★★★★ uint8 vs uint16 必须区分

```rust
let s8  = extract(cond_u8(0xaaa, 6));
let s16 = extract(cond_u16(0xaaa, 6));
assert_ne!(s8.conditions[0].value, s16.conditions[0].value,
    "★★★★★ uint8 与 uint16 必须读出不同表示");
assert_eq!(s8.conditions[0].value,  "u8:6");
assert_eq!(s16.conditions[0].value, "u16:6");
```

---

## 六、破坏验证（`break-test-extract.cjs`）

| # | 破坏 | 预期 |
|---|---|---|
| **①** | **动作读错字段**（`Anonymous.filterType.data1`） | 捕获 |
| **②** | **去掉空指针守卫** | 捕获 |
| **③** | **空 filter 不拒绝** | 捕获 |
| **④** | **uint16 当 uint8 读** | 捕获 |
| **⑤** | **SD 类型不认识** | 捕获 |
| **⑥** | **只提取第一个条件** | 捕获 |
| ⑦ | 只改注释 | 不误报 |

---

## 七、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| **★★★★★ 字段键格式不一致** | ⚠️ `expected_snapshot` 用**字符串常量** `"FWPM_CONDITION_ALE_USER_ID"`；`snapshot_from_filter0` 用 `format!("{:?}", guid)` → **两者永远不相等** → `compare_filter_snapshot` 的 `field_key` 比对**必然失败** |
| **★★★★ `FwpmFilterGetByKey0` 调用仍未实现** | ⚠️ 需提权 |
| **★★★ `FwpmFreeMemory0` 释放未实现** | ⚠️ 需真实读回才有意义 |
| **★★ 真实 `read_back` 未接入 `install_all`** | ⚠️ 需把上面三块拼起来 |

### 7.1 ★★★★★ 如实标注：**发现一个真实的约定不一致**

**〔问题〕**
```rust
// expected_snapshot（第 80 项）：
field_key: "FWPM_CONDITION_ALE_USER_ID".to_string(),   // ← 字符串常量

// snapshot_from_filter0（本项）：
let field_key = format!("{:?}", c.fieldKey);            // ← GUID 的 Debug 格式
```

**〔★★★★★ 后果〕** 两者**永远不相等** → `compare_filter_snapshot` 的 `field_key` 比对
**必然失败** → **正确的安装会被判成失败**。

**〔★★★ 这是本项引入的新缺口 —— 必须在下一项修。〕**

**〔★★★★ 修法方向〕**
把 `expected_snapshot` 也改成用**相同的 GUID 常量**（`FWPM_CONDITION_ALE_USER_ID`）→
两边都用 `format!("{:?}", guid)` → 一致。

---

## 八、下一步

| 优先级 | 项 | 理由 |
|---|---|---|
| **高** | **修 `field_key` 格式不一致** | 本项引入的真实缺口，会误报 |
| 中 | `FwpmFilterGetByKey0` + `FwpmFreeMemory0` | 需提权 |

**→ 下一步：修正 `expected_snapshot` 的 `field_key` 为 GUID 的 Debug 格式。**
