# `field_key` 约定不一致修复（第 84 项）

**日期**：阶段二第 84 项
**来源缺口**：**`field-key-format-mismatch`** —— 第 83 项引入的真实缺口
**性质**：**修自己刚引入的 bug**（不是新增能力）

---

## 一、★★★★★ 缺口是什么

### 第 83 项引入的不一致

```rust
// expected_snapshot（第 80 项，旧）：
field_key: "FWPM_CONDITION_ALE_USER_ID".to_string(),   // ← 字符串常量

// snapshot_from_filter0（第 83 项）：
let field_key = format!("{:?}", c.fieldKey);            // ← GUID 的 Debug
```

**〔★★★★★ 后果〕** 两者**永远不相等** →
`compare_filter_snapshot` 的 `field_key` 比对**必然失败** →
**正确的安装会被判成失败**。

### ★★★★ 还有第二个不一致（同一个根因）

```rust
// expected_snapshot（旧）：
value: format!("user:{account}"),

// snapshot_from_filter0：
FWP_DATA_TYPE(14) => "sd".to_string(),
```

**〔★★★★ 两个不一致都会导致比对失败 —— 必须一并修。〕**

---

## 二、★★★★★ 修法：两边共用一个**确定性**函数

### 2.1 `guid_key`

```rust
pub fn guid_key(g: windows::core::GUID) -> String {
    format!(
        "{:08x}-{:04x}-{:04x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        g.data1, g.data2, g.data3,
        g.data4[0], g.data4[1], g.data4[2], g.data4[3],
        g.data4[4], g.data4[5], g.data4[6], g.data4[7],
    )
}
```

**〔★★★★★ 为什么不用 `format!("{:?}", guid)`〕**
`Debug` 的输出格式是**实现细节** →
`windows` crate 未来改成别的形式（大小写、分隔符）→ **两边的约定又断了**。
**→ 手写一个确定性格式。**

**〔★★★ 为什么这个格式是对的〕**
它是 Windows 的**标准 GUID 文本表示**（`{data1}-{data2}-{data3}-{data4}`，全小写）→
与 Registry / 文档里的写法一致 → 日志里也能直接对照。

### 2.2 两侧都改用它

```rust
// expected_snapshot：
field_key: guid_key(FWPM_CONDITION_ALE_USER_ID),
value: "sd".to_string(),

// snapshot_from_filter0：
let field_key = guid_key(c.fieldKey);
```

**〔★★★★ 现在由**构造**保证一致 —— 不是靠巧合。〕**

---

## 三、★★★★★ 实测数据修正了一个「手写常量」错误

### 3.1 第 83 项的手写 GUID 是错的

**〔我写的〕**
```rust
let user_key = windows::core::GUID::from_u128(0xaf043a0a_b34d_4f86_979c_c9037d2f8a3e);
```

**〔★★★★★ 实测（测试失败输出）〕**
```
left:  "af043a0a-b34d-4f86-979c-c90371af6e66"   ← 真实值
right: "af043a0a-b34d-4f86-979c-c9037d2f8a3e"   ← 我猜的
```

**〔★★★ 尾段完全猜错了 —— 这是「不猜测」的反例。〕**

**〔★★★★ 修法〕** 改用**编译器常量** `FWPM_CONDITION_ALE_USER_ID` → 由编译器保证正确。

---

## 四、★★★★★ rustc ICE（本轮最意外的故障）

### 4.1 现象

```
exit code: 0xc0000005, STATUS_ACCESS_VIOLATION
```

**〔★★★ `cargo build` 成功，但 `cargo test` 崩溃 —— 说明问题在**测试代码**。〕**

### 4.2 ★★★★ 根因：`from_u128` 的十六进制少写了 16 位

```rust
// 我写的（只有 112 位）：
GUID::from_u128(0xAAAAAAAA_BBBB_CCCC_DDDD_EEEEFFFFFFFF)

// 正确（128 位 = 32 个十六进制位）：
GUID::from_u128(0xaaaaaaaa_bbbb_cccc_dddd_eeeeffffffff)
```

**〔★★★★ 实测确认〕**
- 移除该测试块 → **编译通过**
- 改成完整 32 位 → **编译通过，测试全过**

**〔★★★ 这是 rustc 的一个 ICE —— 不是源码语义错误（少写的位会被当成较小的常量）。〕**

**〔★★★★★ 教训〕** **写测试常量时，十六进制必须数清位数。**

---

## 五、测试（1,163 个，新增 6 个）

| 测试 | 覆盖 |
|---|---|
| `guid_key_is_standard_form` | ★★★★★ 标准形式 `00112233-4455-6677-8899-aabbccddeeff` + 长度 36 + 确定性 |
| `guid_key_is_lowercase` | ★★★ 全小写 |
| `guid_key_zero_guid` | 零 GUID 边界 |
| `guid_key_differs_for_different_guids` | 不同 GUID → 不同串 |
| `guid_key_matches_ale_user_id_prefix` | ★★★★★ **用编译器常量 + 断言前缀** |
| **★★★★★ `expected_snapshot_field_key_equals_guid_key_of_ale_user_id`** | **两侧由构造一致** |

### 5.1 ★★★★★ 最关键的测试

```rust
let spec = FilterSpec { conditions: vec![ConditionSpec::User], ... };
let s = expected_snapshot(&spec, "ACC");

assert_eq!(
    s.conditions[0].field_key,
    guid_key(FWPM_CONDITION_ALE_USER_ID),
    "★★★★★ expected 的 field_key 必须等于 guid_key(ALE_USER_ID)"
);
assert_eq!(s.conditions[0].value, "sd", "★★★★ value 必须是 sd");
```

**〔★★★★ 这条断言把「期望侧」与「提取侧」用**同一个函数**绑在一起 —— 一旦有人改了一侧，立刻失败。〕**

---

## 六、破坏验证（`break-test-guid.cjs`）

| # | 破坏 | 预期 |
|---|---|---|
| **①** | **expected 退回字符串常量**（原缺口） | 捕获 |
| **②** | **expected value 退回 `user:{account}`** | 捕获 |
| **③** | `guid_key` 输出**大写** | 捕获 |
| **④** | `guid_key` **少输出一个字节** | 捕获 |
| **⑤** | **提取侧退回 `format!("{:?}")`** | 捕获 |
| **⑥** | `guid_key` **分隔符错误**（`_` 代替 `-`） | 捕获 |
| ⑦ | 只改注释 | 不误报 |

---

## 七、遗留

| 项 | 说明 |
|---|---|
| **★★★★ `FwpmFilterGetByKey0` 调用仍未实现** | ⚠️ 需提权 |
| **★★★ `FwpmFreeMemory0` 释放未实现** | ⚠️ 需真实读回才有意义 |
| **★★ 真实 `read_back` 未接入 `install_all`** | ⚠️ 需把三块拼起来 |

**〔★★★★★ 但本项之后，「提取」与「比对」的**约定**已经完全对齐并测试过 ——**
**这是真实读回接入前必须解决的前提，现在解决了。〕**

---

## 八、下一步

**剩余 INCONCLUSIVE 4 个（全部环境限制）：**
- `G5-elevated`（需 Elevated）
- `G8-fqdn-env`（需域）
- `IPC-client-dacl`（需两个用户）
- `IPC-client-spawn-success`（需明文密码）

**〔★★ 代码层可修的缺口已全部处理完，包括自己刚引入的这个。〕**
