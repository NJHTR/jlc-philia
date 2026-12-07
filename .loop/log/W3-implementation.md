# W3 实现日志：WFP 会话级持久化

**日期**：阶段二第 35 项（第 3 层第 7 项 = **最后一项**）
**设计文档**：`.loop/fusion/design/W3.md`（395 行）
**源码依据**：`codex-rs/windows-sandbox-rs/src/wfp.rs`（413 行）
- `:68`（★★★★★ 注释："These values are Codex-owned identities; do not regenerate
  them unless we intentionally want to orphan old objects and create a new WFP namespace."）
- `:72`（`PROVIDER_KEY` 固定 GUID）
- `:73`（`SUBLAYER_KEY` 固定 GUID）
- `:93`（`install_wfp_filters_for_account` —— `Engine::open(INFINITE)`）
- `:102`（`remove_wfp_filters` —— **1_000ms 短超时**）
- `:132`（`Engine::open` —— **只设 `txnWaitTimeoutInMSec`，不设 `flags`**）
- `:256`（`ensure_provider` —— `FWPM_PROVIDER_FLAG_PERSISTENT` + 幂等）
- `:290`（`weight: 0x8000`）
- `:375`（`delete_filter_if_present` —— `NOT_FOUND` 视为成功）

---

## 一、★★★ 必须先说清 W3 与 W1 的区别

| 层面 | 标志 | 作用 |
|---|---|---|
| **对象**（W1） | `FWPM_*_FLAG_PERSISTENT` | 对象写入持久存储（跨会话保留） |
| **会话**（W3） | `FWPM_SESSION_FLAG_DYNAMIC` | 引擎关闭时**自动删除**本会话加的对象 |

### ★★★ 两者的关系（本项核心）

- 若设 `DYNAMIC` → 引擎关闭时**无论对象是否 PERSISTENT** 都可能被清（会话作用域优先）
- 若**不设** `DYNAMIC`（codex 的做法）→ 会话不加作用域限制 → `PERSISTENT` 才真正生效

**→ 「不设 DYNAMIC」是 `PERSISTENT` 能生效的**前提**。**

### 1.1 因果链（为什么设 DYNAMIC 会致命）

```text
① 安装发生在**提权 helper 进程**里（S1）
② 强制发生在**之后的沙箱运行时进程**里
③ 若会话是 DYNAMIC → helper 退出时引擎关闭 → 规则被删 → **沙箱无网络限制**
```

**→ 安全完全失效，且用户看不见（只是「网络能用」）。**

### 1.2 ★★ 我方对 codex 的加固

**codex 靠「不写 `session.flags`」隐式保证**（`zeroed()` = 0）。
**但那没有防护** —— 将来有人加一行 `session.flags = DYNAMIC` 就悄悄破坏了安全。

**→ 我方把「必须是 0」变成**可测试的显式检查**：**

```rust
pub fn check_session_is_persistent(flags: u32) -> Result<(), String> {
    if flags & FWPM_SESSION_FLAG_DYNAMIC != 0 {
        return Err(format!(
            "★★★ WFP 会话被设为 DYNAMIC（flags={flags:#x}）—— \
             这会让提权 helper 退出时**删掉所有防火墙规则** → 沙箱无网络限制。\
             必须保持 flags=0（持久会话）"
        ));
    }
    Ok(())
}
```

**有测试 4 个 + 破坏场景①（4 个测试失败）。**

---

## 二、★★★★★ GUID 隔离（一个真实风险）

**codex `:68` 注释：**
> "These values are Codex-owned identities; do not regenerate them unless we
>  intentionally want to orphan old objects and create a new WFP namespace."

### 2.1 为什么必须用不同的 GUID

若我方与 codex 用**相同**的 GUID：
- 用户同时装了 codex 与 jlc → **互相删除对方的规则**
- 更糟：codex 卸载时删掉 provider → 我方的 filter 变成**孤儿**

**→ 我方用一次性生成的 UUID v4 值：**
```rust
pub const PROVIDER_KEY: ObjectKey = ObjectKey::from_u128(0x7c4a_9e21_b583_4f6d_a8e2_3b91_5d47_c60f);
pub const SUBLAYER_KEY: ObjectKey = ObjectKey::from_u128(0x1f8b_5d3a_c942_47e1_9b60_2fa8_7d35_e4c2);
```

**有测试 `our_guids_differ_from_codex` + 破坏场景②。**

### 2.2 ★★★ 为什么必须固定（不能随机）

持久对象跨进程跨重启存在 → **必须能稳定找到它们才能更新/卸载**。

**改了 GUID → 旧的持久对象变孤儿（无法通过新代码找到）。**

---

## 三、★★★★★ 实测发现的字节布局陷阱（本项最重要的实测）

### 3.1 我原本的错误假设

```rust
pub const fn from_u128(v: u128) -> Self {
    Self { bytes: v.to_le_bytes() }   // ← 错！
}
```

**测试立即失败：**
```text
left:  "a6496f41-e5d1-9117-5347-48391cd3312e"
right: "2e31d31c-3948-4753-9117-e5d1a6496f41"
```

### 3.2 探针实测（`probe_guid_layout`）

```text
输入 u128 = 0x01020304_0506_0708_090a_0b0c_0d0e_0f10

data1 = 0x01020304   ← 取 u128 的**高 32 位**（大端解释）
data2 = 0x0506       ← 次 16 位
data3 = 0x0708       ← 再 16 位
data4 = [09,0a,0b,0c,0d,0e,0f,10]  ← 剩余 8 字节原样

内存布局 = [04,03,02,01, 06,05, 08,07, 09,0a,0b,0c,0d,0e,0f,10]
           ← data1/data2/data3 以**小端**存储（x86 上 u32/u16 的自然字节序）
```

### 3.3 真实规律（两条）

| # | 规则 |
|---|---|
| **①** | **逻辑值**按**大端**拆分成 4+2+2+8 → `data1/data2/data3/data4` |
| **②** | **内存**里 `data1/data2/data3` 按**小端**存储，`data4` **原样**存储 |

**→ `GUID::from_u128` 不是 `to_le_bytes()`，也不是 `to_be_bytes()`。**

### 3.4 ★★★ 为什么这个陷阱致命

**这个 `ObjectKey` 最终要传给 `FwpmProviderAdd0` / `FwpmSubLayerAdd0`
的 `providerKey` / `subLayerKey` 字段（那是 `windows::core::GUID`）。**

**若字节布局不同** → 传给 WFP 的是**另一个 GUID** →
**卸载时找不到对象 → 持久对象变孤儿，永远无法清理** →
**用户的网络被永久限制**。

**有测试 `guid_bytes_match_windows_guid_layout`（精确断言 16 个字节）
+ 破坏场景⑧（3 个测试失败）。**

### 3.5 ★ 一个额外收获

**`windows::core::GUID` 没有实现 `Display`**（只有 `Debug`）→
我方自己实现了标准 GUID 格式的 `Display`，便于日志与诊断。

---

## 四、★★★ 删除顺序（依赖关系）

```text
provider  ←── sublayer  ←── filter
```

### 4.1 安装顺序（与删除相反）

**来源：codex `:93`（`install_wfp_filters_for_account` 的实际顺序）**
```rust
ensure_provider(...)?;
ensure_sublayer(...)?;
add_filter(...)...;   // 多个
```

### 4.2 删除顺序

**来源：codex `:102`（`remove_wfp_filters` 的实际顺序）**
```rust
for spec in FILTER_SPECS { delete_filter_if_present(...)?; }
FwpmSubLayerDeleteByKey0(...);
FwpmProviderDeleteByKey0(...);
```

**〔为什么必须先删 filter〕**
删 sublayer 时若仍有 filter 引用它 → **失败**。

**有测试 3 个：**
- `removal_order_is_filter_then_sublayer_then_provider`
- `install_order_is_reverse_of_removal`
- `install_follows_dependency_order` / `removal_follows_dependency_order`（断言**实际调用顺序**）

**破坏场景③④ → 各导致 2 个和 1 个测试失败 ✅**

---

## 五、★★ 幂等与「未找到」码

**来源：codex `:375`（`delete_filter_if_present`）**
```rust
ensure_success_or(result, "FwpmFilterDeleteByKey0",
    &[FWP_E_FILTER_NOT_FOUND as u32, FWP_E_NOT_FOUND as u32])
```

**三种对象有不同的「未找到」码：**

| 对象 | 码 |
|---|---|
| Filter | `FWP_E_FILTER_NOT_FOUND` = `0x8032_0006` |
| Sublayer | `FWP_E_SUBLAYER_NOT_FOUND` = `0x8032_0003` |
| Provider | `FWP_E_PROVIDER_NOT_FOUND` = `0x8032_0002` |

**有测试 `not_found_codes_are_distinct` + 破坏场景⑩。**

### 5.1 ★★★ 一个诚实的边界标注

**「NOT_FOUND 视为成功」的语义责任归**后端实现**（系统调用层），不在本模块的逻辑层。**

**→ 破坏验证场景⑤ 改的是 mock（测试辅助代码）→ 逻辑层看不到 → 抓不到。**

**〔我方用什么补上这个空白〕**
- `removal_asks_backend_to_delete_every_object_exactly_once` ——
  断言「每个对象都被 delete 恰好一次」（漏调用会被抓）
- `removal_reports_when_backend_says_not_found` ——
  断言「后端全说 NOT_FOUND 时卸载仍成功」（逻辑层不额外判失败）

**→ 如实标注：这一层无法验证「后端是否正确处理 NOT_FOUND」。**

---

## 六、★★ 超时设定（照 codex 的不对称）

| 场景 | 超时 | 来源 |
|---|---|---|
| 安装 | `u32::MAX`（INFINITE） | codex `:93` |
| **卸载** | **1,000ms** | codex `:104` |

**〔codex `:103` 注释〕**
> "Leave time for other cleanup if a WFP policy writer holds the transaction lock."

**→ 卸载时不能长时间阻塞。**

**有测试 `timeouts_match_codex` + 破坏场景⑦。**

---

## 七、★★★★★ 一致性检查（我方新增，codex 没有）

### 7.1 为什么需要

**场景**：用户手动删了 WFP 规则（或第三方安全软件删了）→
我方以为「已安装」→ 沙箱运行时**以为网络被限制，实际没有** →
**静默的安全失效**。

### 7.2 ★★★ 三种状态必须区分

| 状态 | 含义 | 处置 |
|---|---|---|
| **全部存在** | 正常 | 无操作 |
| **全部缺失** | 未安装，或已完整卸载 | **正常**（不是错误） |
| **部分缺失** | **被外部破坏** | **必须告警/重装** |

### 7.3 ★★★★★ 一个真实的实现缺陷（被补的测试抓到）

**原实现：**
```rust
pub fn is_all_absent(&self) -> bool {
    self.provider == Absent && self.sublayer == Absent
        && self.missing_filters.len() > 0     // ← 只要求「至少一个」缺失！
}
```

**〔后果〕**
若只有**一个** filter 存在、其余全缺、provider/sublayer 也缺 →
`is_all_absent` 返回 **true** → 被当成「未安装」→
**那个残留的 filter（可能还在限制网络）被静默忽略**。

**〔修正〕**
要求 **所有** filter 都缺失 → 需要知道总数 →
**给 `ConsistencyReport` 加 `total_filters` 字段**：
```rust
self.missing_filters.len() == self.total_filters
```

**〔这是补测试时自己发现的真实缺陷，不是破坏验证抓到的〕**
→ 补的测试 `consistency_all_absent_requires_all_three_groups_absent` 立即暴露。

**最终有测试 6 个 + 破坏场景⑨（2 个测试失败）。**

---

## 八、★★★★★ 一个真实缺陷的记录：filter key 策略

### 8.1 codex 的做法

**`FILTER_SPECS` 的每一项有**固定的 `spec.key`** →
卸载时 `delete_filter_if_present(engine, &spec.key)` —— **按固定 key 删**。

### 8.2 我方 W1 的做法（已知缺陷）

**`filterKey: zero_guid`** —— 让 WFP **自动生成 key** →
卸载时**无法按 key 删**。

### 8.3 ★★★ 后果

| 策略 | 卸载方式 | 优点 | 缺点 |
|---|---|---|---|
| **固定 key**（codex） | 按 key 精确删 | 简单、幂等 | 需要预先定义 key 列表 |
| **自动 key**（我方 W1） | 必须枚举/按 provider 删 | 安装简单 | **ID 未持久化 → 重启后无法清理** |

**→ 这是我方 W1 的一个真实缺陷，本项如实记录。**

**有测试 `fixed_key_supports_deletion_auto_does_not` +
`auto_key_explanation_admits_defect`。**

**〔为什么现在就记录而不立即修〕**
修 W1 需要重新生成 filter key 列表 + 改 `add_filter` 的 `filterKey` →
那是 W1 的改动范围。**→ 本项只记录缺陷，修复留给 W1 的后续迭代。**

---

## 九、测试（35 个）

| 组 | 数量 | 覆盖 |
|---|---|---|
| **★★★★★ 会话标志** | 6 | 常量值 / 持久通过 / **DYNAMIC 被拒** / DYNAMIC+其它位 / **安装拒绝** / **卸载拒绝** |
| **★★★ GUID 隔离** | 4 | **与 codex 不同** / 非零 / Display 稳定 / 往返 |
| **★★★★★ 字节布局** | 1 | **与 `windows::GUID` 一致** |
| **★★★ 顺序** | 4 | 删除顺序 / 安装相反 / **实际安装顺序** / **实际删除顺序** |
| **★★ 幂等** | 5 | NOT_FOUND 成功 / 双次卸载 / 码互异 / **每个对象恰好删一次** / **全 NOT_FOUND 也成功** |
| **★★★ 事务** | 3 | 安装失败 abort / 卸载失败 abort / commit 失败 |
| **★ 超时** | 2 | 照 codex / 卸载 < 安装 |
| **★★★★★ 一致性** | 6 | 全在 / 全缺 / 部分缺 / **provider缺sublayer在** / **sublayer缺provider在** / **全缺需三者都缺** |
| **★★★★★ W1 缺陷记录** | 2 | 固定 key 支持删除 / **自动 key 如实承认缺陷** |
| 参数完整性 | 2 | 返回 filter 数 / 无 filter 仍建 provider+sublayer |

---

## 十、破坏验证（`break-test-w3.cjs`）

**10 个破坏全部被捕获 + 1 个符合预期不可观测 + 无害改动通过**

| # | 破坏 | 抓到者 |
|---|---|---|
| **①** | **★★★★★ 会话设 DYNAMIC** | **4 个测试** |
| **②** | **★★★★★ GUID 改成 codex 的** | `our_guids_differ_from_codex` |
| **③** | **★★★ 删除顺序错** | 2 个测试 |
| ④ | ★★★ 安装顺序错 | 1 个测试 |
| **⑤** | ★★ 幂等失效 | **符合预期不可观测**（见 §5.1） |
| **⑥** | **★★★ 中途失败不 abort** | `install_aborts_on_failure` |
| ⑦ | ★★ 卸载超时改成相同 | `timeouts_match_codex` |
| **⑧** | **★★★★★ GUID 字节布局用 `to_le_bytes`** | **3 个测试** |
| **⑨** | **★★ 一致性不区分全缺/部分缺** | **2 个测试** |
| ⑩ | ★★ 三种「未找到」码混用 | `not_found_codes_are_distinct` |
| ⑪ | ★ GUID 全零 | `guids_are_not_zero` |
| ⑫ | 只改注释 | ✅ 不误报 |

### 10.1 ★★ 两个场景的调整

**⑤：改为「符合预期不可观测」。**
破坏点是 mock（测试辅助代码），不是被测代码 → 逻辑层看不到。
**已用两个新测试补上逻辑层能保证的部分**（见 §5.1）。

**⑨：锚点更新。**
第一版锚点指向的旧实现 `missing_filters.len() > 0` 本身就是一个真实缺陷，
已被补的测试抓到并修正 → 现在破坏「正确实现」。

---

## 十一、构建产物检查

```text
[1] build --release    exit 0
[2] jlc-sandbox.exe (226 KB)
    ✅ 临时探针已删除
[3] --recon: exit=0, 612 字节
[4] lib 单测 707 passed
    no_reparse 集成 6 passed
    acl_mutex 集成 5 passed
[5] 系统完整性 + ★ W3 特有检查
    TEMP ACL 完整: ✅
    无残留 UAC 进程: ✅
    测试临时目录无残留: ✅
    W3 纯逻辑不安装真实 WFP 对象: ✅
    ★ 无 JLC WFP 对象残留: ✅
```

---

## 十二、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| **★★★★★ 持久对象是否跨重启保留** | ⚠️ **三条路径全部受阻**（实测确认，不是没试） |
| **DYNAMIC 是否真的会覆盖 PERSISTENT** | ⚠️ 未实测（需要提权） |
| **真实 `FwpmProviderAdd0` / `FwpmSubLayerAdd0`** | ⚠️ 未调用（需提权，实测 `FwpmFilterAdd0` → 5） |
| **`FwpmProviderDeleteByKey0` / `FwpmSubLayerDeleteByKey0`** | ⚠️ 未调用 |
| **真实枚举查询对象是否存在** | ⚠️ 一致性检查用了闭包抽象，未接真实 `FwpmFilterEnum` |

### 12.1 ★★★ 三条实测路径全部受阻（如实记录）

| 尝试 | 结果 |
|---|---|
| `netsh wfp show state` | **exit=1，需要管理员** |
| PowerShell 枚举 `HKLM\SYSTEM\CurrentControlSet\Services\BFE\Parameters\Policy\Persistent` | **键存在但子键被拒** |
| .NET `Registry.OpenSubKey`（绕过 PS 限制） | **同样被拒**（`不允许所请求的注册表访问权`） |

**〔为什么 .NET 也失败〕**
不是 PowerShell 的限制，是**内核 ACL**：
`HKLM\SYSTEM\...\BFE\...` 只对 SYSTEM/Administrators 可读。

**→ 这是真实的权限边界，不是探针问题。**

### 12.2 ★★★ 这两个未知项对 U1 的影响

**若「重启后规则还在且卸载不清理」→ 用户重启无法恢复网络。**

**→ U1 必须把 WFP 清理当作必做项，不能当成「可选」。**

**这在设计上已经确定（U1 的 `RemoveWfpFilters` 步骤），不依赖那两个未知项。**

---

## 十三、★★★ 阶段二全部完成

```text
第 0 层  8/8  ✅
第 1 层  8/8  ✅
第 2 层  5/5  ✅（I3 / W1 / S4 实现 + S2 / W2 覆盖）
第 3 层  7/7  ✅（H1 / H1-acl / H2 / H3 / I6 / U1 / W3）
系统调用层  3/3 ✅（A8-sys / I5-sys / S1-sys）
```

**lib 单测：707 个**

---

## 十四、下一步（阶段二的收尾工作）

**剩余必须做的接线**（各轮发现的缺口）：

| # | 缺口 | 来源 |
|---|---|---|
| **1** | **A8 授权时写 `GrantedPaths` + U1 撤 ACL 时读** | U1 发现 |
| **2** | **W1 的 filter 改用固定 key**（现在用 `zero_guid`） | W3 发现 |
| **3** | H1 的 `.sandbox-bin/` 保护 ACL 在提权场景的验证 | H1-acl 发现 |
| **4** | 融合设计文档的最终报告章节（含所有 INCONCLUSIVE 汇总） | 全程积累 |
