# G2 实现日志：W1 的 filter 改用固定 key

**日期**：阶段二第 37 项（收尾接线第 1 项）
**来源缺口**：W3 发现的 **G2**（融合设计文档 §10.3.6）
**源码依据**：
- codex `wfp.rs:99-125`（`install_wfp_filters_for_account` —— 用 `spec.key`）
- codex `wfp.rs:375`（`delete_filter_if_present` —— **按 key 删 + 两个 NOT_FOUND 码幂等**）

---

## 一、★★★ 修的是什么缺陷

### 1.1 原实现（W1）

```rust
filterKey: zero_guid,      // ← 让 WFP 自动生成 key
providerKey: zero_guid,    // ← 不属于任何 provider
subLayerKey: zero_guid,    // ← 不挂在我们的 sublayer 下
```

### 1.2 后果（真实故障链）

```text
① FwpmFilterAdd0 返回一个 filter_id
② 但 filter_id 【没有被持久化】
③ 进程重启 → 不知道 ID
④ 卸载时只能用 delete_filter_by_id → 【没有 ID 可删】
⑤ → filter 变孤儿 → 【用户的网络被永久限制】
```

**→ 这是 `wfp_persistent` 的 W3 那一轮就发现并记录的缺口（G2）。**

### 1.3 codex 的做法

```rust
// wfp.rs:99-125
for spec in FILTER_SPECS {
    delete_filter_if_present(engine.handle, &spec.key)?;   // 先按 key 删（幂等）
    add_filter(engine.handle, spec, &user_condition)?;     // 再按 key 装
}
```

```rust
// wfp.rs:375
fn delete_filter_if_present(engine: HANDLE, key: &GUID) -> Result<()> {
    let result = unsafe { FwpmFilterDeleteByKey0(engine, key) };
    ensure_success_or(result, "FwpmFilterDeleteByKey0",
        &[FWP_E_FILTER_NOT_FOUND as u32, FWP_E_NOT_FOUND as u32])
}
```

**→ 固定 key + 按 key 删 + NOT_FOUND 幂等 = 卸载跨重启可靠。**

---

## 二、★★★ 修正内容（四处）

### 2.1 `FilterSpec` 新增 `key` 字段

```rust
pub struct FilterSpec {
    pub name: String,
    pub description: String,
    pub layer: FilterLayer,
    pub conditions: Vec<ConditionSpec>,
    /// ★★★★★ 固定 filter key（不是零 GUID）
    pub key: FilterKey,
}

/// 复用 W3 的 `ObjectKey` —— 字节布局已由 `probe_guid_layout` 实测确认
pub type FilterKey = crate::wfp_persistent::ObjectKey;
```

**〔★ 为什么复用 `ObjectKey` 而不是自己定义〕**
W3 那一轮已用探针**实测确认** `ObjectKey` 的字节布局与 `windows::core::GUID` **完全一致**。
→ 复用可以**继承那个实测结论**，避免重复踩同一个陷阱。

### 2.2 新增两个固定 key 常量

```rust
pub const BLOCK_ALL_V4_KEY: FilterKey =
    FilterKey::from_u128(0x4d2a_8f17_c635_4b90_8e27_1a63_d85f_2c74);
pub const BLOCK_ALL_V6_KEY: FilterKey =
    FilterKey::from_u128(0x9b53_e0c1_7a48_42d6_b3f9_5c82_0e71_a4d6);
```

**〔★ 值不可随意改〕**
改了 → 旧 filter 变孤儿（无法通过新代码找到）。

### 2.3 `add_filter` 三个 key 全部改为固定

```rust
let filter_key    = guid_from_object_key(&spec.key);
let provider_key  = guid_from_object_key(&crate::wfp_persistent::PROVIDER_KEY);
let sublayer_key  = guid_from_object_key(&crate::wfp_persistent::SUBLAYER_KEY);

let filter = FWPM_FILTER0 {
    filterKey: filter_key,              // ★ 固定
    providerKey: &provider_key,         // ★ 归属我们的 provider
    subLayerKey: subloyer_key,          // ★ 挂在我们的 sublayer 下
    ...
};
```

**〔★★ 为什么 provider/sublayer 也要固定〕**
原来全用零 GUID → filter **不属于任何 provider** →
卸载时**无法按 provider 定位**，也无法用 `FwpmProviderDeleteByKey0` 清理。

**→ 与 W3 的持久 provider/sublayer 对接后，卸载可以走完整依赖顺序：
先删 filter（按 key）→ 再删 sublayer → 最后删 provider。**

### 2.4 新增 `delete_filter_by_key`

```rust
pub unsafe fn delete_filter_by_key(engine: HANDLE, key: &FilterKey) -> Result<(), String> {
    let guid = guid_from_object_key(key);
    let code = FwpmFilterDeleteByKey0(engine, &guid);

    const FWP_E_FILTER_NOT_FOUND: u32 = 0x8032_0006;
    const FWP_E_NOT_FOUND: u32 = 0x8032_0001;

    // ★ 幂等：两个 NOT_FOUND 都算成功
    if code == 0 || code == FWP_E_FILTER_NOT_FOUND || code == FWP_E_NOT_FOUND {
        return Ok(());
    }
    Err(format!("FwpmFilterDeleteByKey0({key}) 失败: Win32 {code}"))
}
```

**〔★ `delete_filter_by_id` 保留但降级为「辅助」〕**
按 ID 删只在**同一次进程**里有效。
**卸载必须用 `delete_filter_by_key`**（跨重启稳定）。

### 2.5 ★★★ `guid_from_object_key`（字节布局关键）

```rust
fn guid_from_object_key(key: &crate::wfp_persistent::ObjectKey) -> windows::core::GUID {
    let b = key.as_bytes();
    windows::core::GUID {
        data1: u32::from_le_bytes([b[0], b[1], b[2], b[3]]),
        data2: u16::from_le_bytes([b[4], b[5]]),
        data3: u16::from_le_bytes([b[6], b[7]]),
        data4: [b[8], b[9], b[10], b[11], b[12], b[13], b[14], b[15]],
    }
}
```

**〔★★★★★ 为什么这个函数必须精确〕**
若布局不一致 → 传给 WFP 的是**另一个 GUID** →
安装用 A、卸载用 B → **filter 永远删不掉** → 用户网络永久受限。

**→ 基准来自 W3 的 `probe_guid_layout` 实测：**
```text
GUID 内存布局 = data1/data2/data3 小端 + data4 原样
```

---

## 三、测试（75 个，新增 8 个）

| 新增测试 | 覆盖 |
|---|---|
| **`every_filter_has_a_fixed_nonzero_key`** | ★★★★★ 非零 key |
| **`filter_keys_are_distinct`** | 两个 filter 的 key 不同 |
| **`filter_keys_are_stable_constants`** | ★★★ key 稳定（不每次生成） |
| `filter_keys_differ_from_provider_and_sublayer` | 不与 provider/sublayer 冲突 |
| `filter_keys_differ_from_codex` | 与 codex 隔离 |
| **`guid_from_object_key_preserves_bytes`** | ★★★★★ 字节布局精确 |
| **`guid_roundtrip_through_object_key`** | 往返无损 |
| `filter_name_and_key_are_consistent` | v4/v6 名字与 key 对应 |

---

## 四、破坏验证（`break-test-g2.cjs`）

**7 个破坏全部被捕获 + 无害改动通过 + 文件完整性通过**

| # | 破坏 | 抓到者 |
|---|---|---|
| **①** | **★★★★★ filter key 改回零 GUID（原缺陷）** | **3 个测试** |
| **②** | **★★★ 两个 filter 用同一个 key** | **3 个测试** |
| **③** | **★★★ key 每次随机生成** | **3 个测试** |
| **④** | ★★ filter key 与 provider key 相同 | `filter_keys_differ_from_provider_and_sublayer` |
| **⑤** | ★★ filter key 与 codex 相同 | `filter_keys_differ_from_codex` |
| **⑥** | **★★★★★ data1 用大端读** | **2 个测试** |
| **⑦** | ★ data3 字节序错 | 2 个测试 |
| ⑨ | 只改注释 | ✅ 不误报 |

### 4.1 ★★★ 场景③ 的三次修正（值得记录）

**第一版：只插入了随机 key 的**计算**，但 `specs_for` 仍返回固定常量**
（那行只是 `let _ =` 抑制 unused 警告）→ 行为没变 → **抓不到**。

**〔教训：破坏必须真正改变被测行为，否则测试通过是理所当然的。〕**

**第二版：改成破坏 `key:` 赋值 —— 但锚点带了注释文字，不匹配。**

**〔这是本项目第 N 次「锚点在注释里也出现」的陷阱。〕**

**第三版：锚点只匹配**代码行** `key: BLOCK_ALL_V4_KEY,`（源码里唯一出现）→ 立即抓到 3 个测试。**

### 4.2 ★★ 场景⑧ 被我删除

**原本想测「v6 用 v4 的 key（名字与 key 不匹配）」，但我的破坏方式是「删掉测试断言」。**

**→ 删断言不会让测试失败 → 无意义的场景 → 已删除。**

---

## 五、★★★ 一个核验脚本的误报（已修正）

**产物检查第一版报：**
```text
★ filterKey 不再是 zero_guid: ❌
★ subLayerKey 不再是 zero_guid: ❌
```

**〔根因〕**
```js
/filterKey:\s*zero_guid/.test(wfp)   // 扫**全文**
```
把**文档注释里**的示例也算进去了：
- `/// filterKey: zero_guid   ← 让 WFP 自动生成 key`
- `* filterKey: zero_guid     ← 自动生成，卸载无法按 key 删`
- `* subLayerKey: zero_guid   ← 没有 sublayer → 权重/优先级不受控`

**〔修正〕先剔除注释行，再检测真实代码：**
```js
const wfpCode = wfpRaw.split('\n')
  .filter((l) => {
    const s = l.trim();
    return !s.startsWith('//') && !s.startsWith('*') && !s.startsWith('/*');
  })
  .join('\n');
```

**→ 修正后全绿。**

**〔这是「核验脚本报错先怀疑脚本本身」原则的又一次应用。〕**

---

## 六、构建产物检查

```text
[1] build --release    exit 0
[2] jlc-sandbox.exe (226 KB)
[3] --recon: exit=0, 612 字节
[4] lib 单测 715 passed
    no_reparse 集成 6 passed
    acl_mutex 集成 5 passed
[5] 系统完整性 + ★ G2 特有检查
    TEMP ACL 完整: ✅
    无残留 UAC 进程: ✅
    测试临时目录无残留: ✅
    ★ filterKey 不再是 zero_guid: ✅
    ★ providerKey 不再是 zero_guid: ✅
    ★ subLayerKey 不再是 zero_guid: ✅
    ★ filterKey 用 spec.key: ✅
    ★ providerKey 用 PROVIDER_KEY: ✅
    ★ subLayerKey 用 SUBLAYER_KEY: ✅
    ★ delete_filter_by_key 已实现: ✅
    无 JLC WFP 对象残留: ✅
```

---

## 七、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| **★★★ `delete_filter_by_key` 的真实调用** | ⚠️ **未执行** —— 需提权（实测 `FwpmFilterAdd0` → 5） |
| **固定 key 是否真的跨重启可删** | ⚠️ 未验证（与 W3 的跨重启问题同源） |
| **`FwpmFilterDeleteByKey0` 的两个 NOT_FOUND 码** | ⚠️ 码值来自 codex 源码，**我方未实测** |
| **provider/sublayer 是否存在** | ⚠️ 安装时若 provider 不存在 → `FwpmFilterAdd0` 可能失败（**未实测**） |

### 7.1 ★★ 一个新增的依赖风险（如实记录）

**修正后 `add_filter` 使用了固定的 `providerKey` 和 `subLayerKey`。**

**〔这引入了新的前提〕**
`FwpmFilterAdd0` 可能要求 **provider 和 sublayer 已存在**（否则返回错误）。

**〔我方的现状〕**
`wfp_persistent::install_persistent` 会先建 provider → sublayer → filter（依赖顺序正确）。
**但 W1 的 `add_filter` 与 W3 的 `install_persistent` 还没有接线。**

**→ 这是一个新的缺口（G11）：W1 与 W3 的安装编排未合并。**

**〔当前风险〕**
若调用方直接用 W1 的 `add_filter` 而没先建 provider/sublayer →
**可能失败**（错误码取决于 WFP 的实现，**未实测**）。

**〔处置〕**
如实记录为 INCONCLUSIVE + 新缺口 G11。**下一项（G1）之后再处理。**

---

## 八、下一步

**剩余收尾项：G1（A8 ↔ GrantedPaths 接线）。**

**新增缺口：**
- **G11**：W1 的 `add_filter` 与 W3 的 `install_persistent` 未合并（provider/sublayer 必须先建）
