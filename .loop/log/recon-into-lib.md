# `recon` 移入库 + 补测试（第 87 项）

**日期**：阶段二第 87 项
**来源缺口**：**`recon-into-lib`** —— `recon.rs` 194 行零单测，且不在库里
**源码依据**：无外部源码（本项目自身的架构缺口，与第 86 项同类）

---

## 一、★★★★ 缺口

| 文件 | 行数 | `#[test]` | 在库里？ |
|---|---|---|---|
| `recon.rs` | **194** | **0** | ❌（`mod recon;`） |

**〔★★★★ 内容〕** `is_elevated` / `list_local_users` / `list_local_groups` /
`WfpRecon` / `list_wfp_rules` —— 供 `--recon` 子命令与 doctor 使用。

---

## 二、★★★★★ 顺带修正一条**过时的注释**

### 2.1 注释声称的事实当时是假的

**〔`main.rs` 原来的注释〕**
```rust
mod acl_repair;
/* A10：模块在 lib.rs 里，bin 通过 use 引用，避免编译两份 */
mod recon;
```

**〔★★★★★ 实测核实〕**
- `acl_repair`：**不在** `lib.rs` 里（是 `mod acl_repair;`）→ 注释说的「模块在 lib.rs 里」是**假的**
- `recon`：同样**不在** `lib.rs` 里 → 更假

**〔★★★ 这条注释是「声称已优化但实际没做」—— 比没有注释更糟，因为它会让维护者以为不会编译两份。〕**

### 2.2 本项让注释成立

**〔做法〕** 真的把 `recon` 放进 `lib.rs` → `main.rs` 改为 `use jlc_sandbox::recon;` →
**注释里的「模块在 lib.rs 里，bin 通过 use 引用，避免编译两份」这才成立。**

**〔★★★★ 并且把注释本身重写成说明「原注释当时是假的，本项才真正做到」。〕**

**〔★★★ 这符合「不猜测」：不悄悄改掉错误，而是记录错误与修正。〕**

---

## 三、★★★★★ 抽出纯逻辑：三态区分

### 3.1 `WfpRecon` 的三态

```rust
pub enum WfpRecon {
    Ok(Vec<String>),        // 采集成功
    Unavailable(String),    // 未能采集（附原因）
}
```

**〔★★★★ 实际有**三个语义状态**〕**
1. **确实没有规则**（`Ok` 且空）
2. **有规则**（`Ok` 且非空）
3. **查不到**（`Unavailable`）

### 3.2 ★★★★★ 为什么必须区分

**〔doctor 的核心判据〕**
- **查不到** → doctor 必须报 `warn`（信息缺失）
- **确实没有** → doctor 报 `ok`（环境干净）

**〔★★★★★ 若把两者混在一起〕**
**doctor 把「查不到」报成「没装」** →
用户以为没问题，实际**根本没验证过** →
**这是最危险的失败模式：看起来成功。**

### 3.3 新增的纯逻辑方法

```rust
impl WfpRecon {
    pub fn is_confirmed_empty(&self) -> bool {
        matches!(self, Self::Ok(v) if v.is_empty())
    }
    pub fn is_unavailable(&self) -> bool {
        matches!(self, Self::Unavailable(_))
    }
    pub fn rule_count(&self) -> Option<usize> {
        match self {
            Self::Ok(v) => Some(v.len()),
            Self::Unavailable(_) => None,   // ★ 不是 0
        }
    }
}
```

**〔★★★★ `rule_count` 对 `Unavailable` 返回 `None` 而**不是 0**〕**
返回 0 会让调用方以为「有 0 条规则」→ 与「查不到」混淆。

**〔★★★ 本项目第 8 次用「把不可观测的逻辑抽成可测纯函数」。〕**

---

## 四、★★★★★ `list_wfp_rules` 的「如实报告」被测试固化

**〔源码注释〕**
> `FwpmEngineOpen0` 成功，但 `FwpmFilterEnum0` 返回 `0x8032xxxx`。
> 那是 **WFP 错误域**，不是 `ACCESS_DENIED` ——
> 所以不是「没权限」，而是「调用方式不对」或「引擎状态」。
> **具体哪一种推不出** —— 所以返回 `Unavailable` 而不是空列表。

**〔★★★★★ 这条测试的价值〕**
若有人把它改成 `Ok(vec![])`（假装采集成功）→
doctor 会报「没规则」→ **把「查不到」变成「没装」** → 误导。

**〔★★★ 所以测试断言：`list_wfp_rules()` **必须**返回 `Unavailable`，且原因里带实测证据（`0x8032` 或「未定性」）。〕**

---

## 五、测试（1,185 个，新增 6 个）

| 测试 | 覆盖 |
|---|---|
| **★★★★★ `confirmed_empty_only_for_ok_with_no_rules`** | **三态区分** |
| **★★★★ `unavailable_is_flagged_for_doctor_warn`** | **查不到必须可识别** |
| **★★★★★ `rule_count_is_none_when_unavailable`** | **`None` 而不是 `0`** |
| **★★★★★ `three_states_are_mutually_exclusive`** | **三态两两互斥** |
| **★★★★★ `list_wfp_rules_is_honest_about_unknown`** | **如实报告被固化** |
| `wfp_recon_partial_eq_works` | 相等性（供测试/日志） |

---

## 六、破坏验证（`break-test-recon.cjs`）

| # | 破坏 | 预期 |
|---|---|---|
| **①** | **`Unavailable` 被算成「确实没有」**（经典缺陷） | 捕获 |
| **②** | **`rule_count` 对 `Unavailable` 返回 `0`** | 捕获 |
| **③** | **`is_unavailable` 取反** | 捕获 |
| **④** | **`list_wfp_rules` 假装成功**（返回 `Ok(vec![])`） | 捕获 |
| **⑤** | **非空 `Ok` 被判成「空」** | 捕获 |
| ⑥ | 只改注释 | 不误报 |

**〔★★★★ 另外验证迁移〕** `in lib` / `not mod in main` / `main uses lib`

---

## 七、遗留

| 项 | 说明 |
|---|---|
| **★★★★★ `main.rs`（1805 行）本身零测试** | ⚠️ CLI 主流程仍无覆盖 |
| **★★★ 库与 CLI 的重复实现（15 个 Win32 API）** | ⚠️ 架构级 |
| **★★ `list_local_users` / `list_local_groups` 无测试** | ⚠️ 需真实枚举（但实测未提权可成功） |

### 7.1 ★★★★★ 如实标注：**两个模块都只是「有了测试入口」**

**〔第 86 + 87 项合计〕**
- 975 行（781 + 194）从「零测试」变成「有测试入口」
- 实际被测：`acl_repair` ~100 行 + `recon` ~50 行 = **约 150 行 / 975 行 ≈ 15%**

**〔★★★★ 但这是必要的起点 —— 没有入口就永远无法逐步补。〕**

---

## 八、下一步

| 优先级 | 项 | 理由 |
|---|---|---|
| **高** | **`main.rs` 的 CLI 主流程测试** | 1805 行零测试，最严重 |
| 中 | 统一 CLI 与库的重复实现 | 架构级 |

**→ 下一步：给 `main.rs` 的关键纯逻辑（如 `resolve_script_command` / `classify_script` /
`build_batch_command_line` / `quote` / `descendants_of`）补测试。**
