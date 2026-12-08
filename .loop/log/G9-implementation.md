# G9 实现日志：错误码 24 vs 22（实为 30 → 24）

**日期**：阶段二第 52 项
**来源缺口**：**G9**（`S4 的错误码数量：文档写 24，代码实现 22`）
**源码依据**：`codex-rs/windows-sandbox-rs/src/setup_error.rs`
- `:16-79`（**`SetupErrorCode` —— 30 个变体**）
- `:98`（`HelperUserProvisionFailed`）
- `:105`（`HelperCapabilitySidFailed`）
- `:112`（`HelperFirewallRuleVerifyFailed`）
- 使用点：`setup_provisioning.rs:796` / `setup_provisioning/firewall.rs:406`/`:413`

---

## 一、★★★★★ 实际差距比「24 vs 22」严重得多

### 1.1 精确测量

```text
codex:  30 个变体
我方:   22 个变体
共通:   20 个
我方新增: 2 个（HelperAclGrantFailed / HelperWfpFilterAddFailed）
codex 有、我方没有: 10 个
```

### 1.2 逐项分类（10 个「缺失」）

| # | codex 的码 | 判定 | 理由 |
|---|---|---|---|
| 1 | `RegisteredServiceTimedOut` | **不采纳** | 我方没有「注册服务」机制（exe + runas helper） |
| 2 | `RegisteredServicePipeClosed` | **不采纳** | 同上 |
| 3 | **`HelperUserProvisionFailed`** | **★ 采纳** | codex `:98`，使用点 `setup_provisioning.rs:796` |
| 4 | `HelperCapabilitySidFailed` | **不采纳** | **codex 自己也没有使用点**（废弃码） |
| 5 | `HelperFirewallComInitFailed` | **不采纳** | 我方用 WFP，不需要 COM 初始化防火墙 |
| 6 | `HelperFirewallPolicyAccessFailed` | **不采纳** | WFP API 无「policy access」概念 |
| 7 | `HelperFirewallPolicyIneffective` | **不采纳** | WFP API 无「policy effective」概念 |
| 8 | `HelperFirewallRuleCreateOrAddFailed` | **已对应** | 我方 `HelperWfpFilterAddFailed` |
| 9 | **`HelperFirewallRuleVerifyFailed`** | **★ 采纳** | codex `:112`，使用点 `firewall.rs:406`/`:413` |
| 10 | `HelperReadAclHelperSpawnFailed` | **不采纳** | 我方没有独立的 read-acl helper 进程 |

**→ 净采纳 2 个 → 22 + 2 = **24**，与设计文档一致。**

---

## 二、★★★★★ 两个采纳的码为什么重要

### 2.1 `HelperWfpFilterVerifyFailed`（本项最重要）

**〔codex 的用法（`firewall.rs:403-419`）〕**
```rust
// Read-back verification: ensure we actually wrote the expected SID scope.
let actual = rule.LocalUserAuthorizedList()?;
if !actual_str.contains(spec.offline_sid) {
    return Err(HelperFirewallRuleVerifyFailed,
        "offline firewall rule user scope mismatch: expected SID ..., got ...");
}
```

**〔★★★★★ 与 `HelperWfpFilterAddFailed` 的本质区别〕**

| 码 | 含义 |
|---|---|
| `HelperWfpFilterAddFailed` | **加失败了**（API 返回错误） |
| `HelperWfpFilterVerifyFailed` | **加成功了，但读回发现写错了** |

**〔为什么后者必须有〕**
WFP 的 `FwpmFilterAdd0` **返回成功不等于规则生效** ——
可能：条件写错（SID 不匹配）/ 掩码错 / 层错 →
filter 装上了但**不拦任何流量** →
沙箱「以为网络被限制，实际没有」→ **静默的安全失效**。

### 2.2 `HelperUserProvisionFailed`

**〔codex 的用法（`setup_provisioning.rs:791-798`）〕**
```rust
if let Err(err) = provision_result {
    if extract_setup_failure(&err).is_some() { return Err(err); }   // ← 已有具体码 → 保留
    return Err(SetupFailure::new(HelperUserProvisionFailed, ...));  // ← 否则兜底
}
```

**→ 「具体码优先，兜底码兜底」。**

**〔为什么需要兜底码〕**
用户供给是**复合操作**（建组 → 建用户 → 设密码 → 建 profile）→
若某个失败没有被更具体的码覆盖 → 只能报 `HelperUnknownError` →
**丢失「是供给阶段失败」这个信息**。

---

## 三、★★★★★ 一个额外发现：codex 的 `HelperCapabilitySidFailed` 是废弃码

**〔实测〕** 用 grep 扫 codex 全库，`HelperCapabilitySidFailed` **只在 enum 定义里出现**，
**没有任何使用点**。

**→ 这是 codex 的**废弃码**（定义了但从未使用）。**

**〔我方处置〕** **不采纳**，如实记录。
**〔★ 这是「不能盲目照抄 codex」的又一个证据。〕**

---

## 四、★★★★★ 修正前的三重问题

```rust
#[test]
fn error_code_count_is_24() {                                    // ← ① 名字写 24
    ...
    assert_eq!(all.len(), 22, "★ 当前 22 个码（设计文档写 24，含 2 个未列出）");
    //                     ↑ ② 断言 22        ↑ ③ 理由注释说「2 个未列出」
}
```

| # | 问题 |
|---|---|
| **①** | **测试名写 24，断言 22** —— 名字与内容不符 |
| **②** | 断言 22，但应该 24 |
| **③** | 理由注释说「设计文档写 24，含 2 个未列出」→ **那 2 个现在列出来了** |

**→ 三者全部修正。**

---

## 五、★★★★★ 新增「穷尽性测试」（防止未来漏加）

```rust
#[test]
fn error_codes_are_exhaustive() {
    fn assert_exhaustive(code: SetupErrorCode) -> u32 {
        match code {
            SetupErrorCode::OrchestratorSandboxDirCreateFailed => 1,
            ...
            SetupErrorCode::HelperUnknownError => 24,
        }
    }
    // 24 个码 → 编号必须唯一
}
```

**〔★★★★★ 为什么需要这条〕**

**`error_code_count_is_24` 是**手工列清单** →**
**若将来有人加了码但忘了加进清单 → 计数仍是 24 → **测试通过但实际是 25**。**

**〔本测试怎么防止〕**
用一个 `match` 把所有变体列出来 ——
**加了新变体而没加进 match → 编译失败（E0004 non-exhaustive）**。
**→ 编译期强制。**

**〔再加一层〕** 24 个编号必须**唯一** →
若有人把两个码映到同一个编号 → 测试失败。

---

## 六、测试（900 个，新增 7 个）

| 测试 | 覆盖 |
|---|---|
| **`error_code_count_is_24`**（修正） | 清单 24 个 + 理由注释更新 |
| **`error_codes_are_exhaustive`**（新增） | ★★★★★ 穷尽 match + 编号唯一 |
| `user_provision_failed_is_helper_side_and_not_retryable` | 归类正确 |
| `wfp_filter_verify_failed_is_helper_side_and_not_retryable` | 归类正确 |
| `new_codes_have_distinct_strings` | 序列化名唯一且与相近码区分 |
| `new_codes_have_explanations` | 解释非空且**说明「加了但不生效」** |
| **`verify_failed_explanation_differs_from_add_failed`** | ★★★★★ 两个解释必须不同 |
| `serialized_codes_use_snake_case` | snake_case |

### 6.1 ★★ 一处修正：我方没有 `as_str()`

**〔第一次写的测试〕** 用 `code.as_str()` → **编译失败**（方法不存在）。

**〔实测〕** 我方用的是 `#[serde(rename_all = "snake_case")]` ——
**没有手写 `as_str()`**。

**〔修正〕** 用 `serde_json::to_string()` 拿字符串（这也是**实际写进 JSON 的形式**）。

**→ 测试更贴近真实行为。**

---

## 七、破坏验证（`break-test-g9.cjs`）

| # | 破坏 | 结果 |
|---|---|---|
| **①** | **计数清单少一个码（23 个）** | ✅ `error_code_count_is_24` |
| **②** | **穷尽 match 编号重复** | ✅ `error_codes_are_exhaustive` |
| **③** | **校验失败的解释与加失败相同** | ✅ 2 个测试 |
| **④** | **序列化名与 AddFailed 相同** | ✅ 2 个测试 |
| **⑤** | **新码归到 orchestrator 侧** | ✅ |
| ⑥ | 只改注释 | ✅ 不误报 |

**5 个破坏全部捕获**

### 7.1 ★★ 一次破坏构造的语法错误

**〔第一次〕** 把 `=> { "..." }` 改成 `=> "..." ; {` → **`match` arm body without braces**（编译错误）。

**〔修正〕** **整块替换**（3 行 → 1 行）→ 语法正确 → 立即抓到 2 个测试。

---

## 八、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| **★★ `HelperWfpFilterVerifyFailed` 的实际使用** | ⚠️ **只在 enum 里**，**没有调用点** —— 与 codex 的 `HelperCapabilitySidFailed` 同样的处境 |
| **★★ WFP 读回校验的实现** | ⚠️ 未实现（需要 `FwpmFilterGetByKey0` 读回并比对条件） |
| **★ 真实 WFP 规则是否真的需要读回校验** | ⚠️ 未实测（需提权装规则后读回） |

### 8.1 ★★★ 一个必须诚实标注的状态

**我加了 `HelperWfpFilterVerifyFailed` 这个码，但**没有实现读回校验的逻辑**。**

**〔这意味着〕**
- ✅ 码存在、语义正确、测试覆盖
- ❌ **没有任何代码会产生这个码**

**→ 这与 codex 的 `HelperCapabilitySidFailed`（废弃码）处境**相同**。**

**〔为什么不一起实现〕**
WFP 读回需要 `FwpmFilterGetByKey0` ——
但 **`FwpmFilterAdd0` 需提权**（实测 → 5）→
真实读回**无法在本环境执行** → 做了也只能是「逻辑层 + Mock」。

**〔→ 如实标注为遗留 G10-wfp-verify，与 G10（H3）分开。〕**

---

## 九、下一步

**剩余缺口（3 个 + 1 新增）：**
| # | 缺口 | 优先级 |
|---|---|---|
| **G9-verify** | **`HelperWfpFilterVerifyFailed` 无使用点**（需实现 WFP 读回校验） | **中** ← 本项新增 |
| G5 | H1 提权场景 ACL | 中 |
| G4 | S1 helper 签名校验 | 低 |
| G10 | H3 `wait_for_complete_frame` | 低 |

**~~G9~~ 本项已修复（码层面），但使用点未实现 → 记为 G9-verify。**
