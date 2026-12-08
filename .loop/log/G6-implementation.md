# G6 实现日志：`validate_current()` —— 防 TOCTOU

**日期**：阶段二第 48 项
**来源缺口**：**G6**（U1 的 `validate_current()` 未实现）
**源码依据**：
- `codex-rs/windows-sandbox-rs/src/uninstall_windows.rs:124`（**`self.users.validate_current()?`**）
- `src/uninstall_windows/principals.rs:44`（**`SandboxUser { name, original_flags, sid }`**）
- `:49`（`set_local_user_flags(name, flags | UF_ACCOUNTDISABLE)`）
- `:58`（**`validate_current`**）
- `:60`（`local_user_flags(name)?` → `None` 则 `continue`）
- `:64-68`（**`ensure!(SID 相同 && 仍禁用)`**）
- `:73`（`restore`）

---

## 一、★★★ 修的是什么缺口

### 1.1 原状态

| | codex | 我方（修前） |
|---|---|---|
| 捕获的数据 | `SandboxUser { name, original_flags, sid }` | **只有 SID 列表** |
| `validate_current` | ✅ 逐账号比对 | ❌ **完全缺失** |

### 1.2 ★★★★★ 为什么这个检查至关重要（TOCTOU）

```text
prepare 阶段：禁用账号 → 捕获快照
        ↓  ← ★★★ 攻击窗口
finish 阶段：删资源
```

**〔攻击场景〕**
在窗口内**删掉账号再重建同名账号**：
- 新账号**是启用的** → 能在 `finish` 期间访问资源
- 它**有新的 SID** → 我方的 `disabled_sids` 指向**旧 SID**
- → `finish` 会**删错对象**（或删不掉），旧账号的句柄/权限仍在

**→ 这是典型的 TOCTOU（time-of-check to time-of-use）。**

---

## 二、★★★★★ codex 的两个条件

```rust
ensure!(
    captured.is_some_and(|user| resolve_sid(name).is_ok_and(|sid| sid == user.sid))
        && flags & UF_ACCOUNTDISABLE != 0,
    "sandbox account changed after being disabled: {name}"
);
```

| # | 条件 | 防什么 |
|---|---|---|
| **①** | **SID 相同** | 账号被删后重建（同名新 SID） |
| **②** | **仍然禁用**（`UF_ACCOUNTDISABLE`） | 有人重新启用 |

**〔★ 两者必须同时成立〕**
只查 ① → 账号被启用也能过（SID 没变）。
只查 ② → 账号被重建且禁用也能过（但那是**别人的**账号）。

---

## 三、★★★ 一个设计差异：`ValidateCurrent` 作为第 0 步

### 3.1 codex 的做法

```rust
pub fn finish(&self, ...) -> Result<()> {
    self.users.validate_current()?;   // ← 直接返回 Err
    ...
}
```

### 3.2 我方的约束

**我方的 `finish` 返回 `UninstallReport`（不是 `Result`）**
—— 因为报告本身有价值（哪些跳过、哪些失败）。

### 3.3 ★★★★★ 选择：加一个显式的第 0 步

```rust
pub enum UninstallStep {
    ValidateCurrent,   // ← 新增，第 0 步
    ReleaseLog,
    ...
}
```

**〔★★★ 为什么不是「在 finish 开头 return early」〕**
若只 return → 报告会是「全空」→ **调用方看不出原因**。
→ 作为**显式步骤**记录 → `report.failures()` 里能看到具体原因。

**〔★ 失败时后续全部 Skipped〕**
因为「账号被换」意味着删资源的**目标可能是错的** → **绝不能继续**。

**〔有测试 `finish_refuses_to_proceed_when_account_changed` 断言后端一次都没被调用〕**

---

## 四、★★★ 一个接口兼容的代价（如实记录）

### 4.1 `PrepareBackend::accounts()` 用默认实现

```rust
fn accounts(&self) -> Vec<SandboxAccount> {
    Vec::new()      // ← 默认空
}
```

**〔为什么要默认实现〕**
旧的后端实现只有 `managed_sids()` → 加一个**无默认值**的方法会破坏所有实现。

### 4.2 ★★★ 这带来一个**真实的退化风险**

**若后端没覆盖 `accounts()`** → 快照为空 → `validate_current` **什么也不校验** → 校验形同虚设。

**〔我的处置〕**
- **不**把默认实现做成「返回 panic」（那会破坏测试）
- **不**静默接受（那会掩盖问题）
- → **有一个测试 `finish_with_empty_accounts_still_succeeds` 明确记录这个行为**
- → **日志与 state.json 里如实标注**

**〔★ 这是接口兼容的代价，不是缺陷 —— 但生产实现必须覆盖 `accounts()`〕**

---

## 五、测试（844 个，新增 15 个）

| 组 | 数量 | 覆盖 |
|---|---|---|
| **validate_current 核心** | 7 | 未变通过 / **被启用** / **SID 变了** / 不存在跳过 / 查询失败 / flags有但SID无 / 空快照 |
| **多账号** | 1 | 逐账号校验（第二个出错能定位） |
| **finish 接线** | 4 | ValidateCurrent 第一个记录 / **失败时后端一次没调用** / 保持 unfinished / 空快照正常执行 |
| **常量** | 1 | `UF_ACCOUNTDISABLE = 0x2` |
| **错误文案** | 1 | 两种错误可区分 |
| **步骤顺序** | 1 | ValidateCurrent 必须是第 0 步 |

**〔★ 全部可在本环境执行（纯逻辑，不需系统调用）〕**

---

## 六、破坏验证（`break-test-g6.cjs`）

| # | 破坏 | 结果 |
|---|---|---|
| **①** | **不检查「仍然禁用」** | ✅ **4 个测试** |
| **②** | **不检查 SID** | ✅ |
| **③** | 账号不存在时报错 | ✅ |
| **④** | **查询失败被当成 AccountChanged** | ✅ |
| **⑤** | **校验失败仍继续执行** | ✅ |
| **⑥** | 校验失败仍标记 `finished` | ✅ **符合预期不可观测** |
| **⑦** | ValidateCurrent 不在第 0 步 | ✅ |
| **⑧** | `UF_ACCOUNTDISABLE` 常量写错 | ✅ |
| ⑨ | 只改注释 | ✅ 不误报 |

### 6.1 ★★★ ⑥ 为什么不可观测

**`finished` **不在** `UninstallReport` 里。**

**〔为什么〕** `finish(mut self)` 按值消费 `self` → 返回后 `self` 已被丢弃 →
`self.finished` **无从观察**。

**〔★ 已覆盖的等价属性〕**
`finish_refuses_to_proceed_when_account_changed` 断言：
- ValidateCurrent = Failed
- 后端一次都没被调用
- 其余步骤全部 Skipped

**→ 这些都比 `finished` 更能反映「没有完成」。**

---

## 七、★★★ 本轮的四次脚本事故

| # | 事故 | 修法 |
|---|---|---|
| **1** | `PreparedUninstall::new` 调用点批量替换时，`vec![...]` 形式的 3 处漏掉（正则不匹配带注释的末行） | 按行号逐个 `splice` 插入 |
| **2** | G6 测试块被插到 `mod tests {` **外面**（定位把孤立的 `#[cfg(test)]` 当成模块起始） | 提取块 → 删除 → 重新插入到真正的 `mod tests {` 内 |
| **3** | 步数断言「共 10 步」→ 现在 11 步；且变量名是 `order` 不是 `steps` | 按行号精确定位后替换 |
| **4** | 破坏场景 ④ 的锚点只到 `{`，替换后括号不匹配 → 编译错误；且留下残行 | **整块替换**（4 行）+ 删除残行 |

**〔★ 共同教训〕**
**「按行号定位 + 打印边界 + 整块替换」** 比「正则替换部分行」可靠得多。
本轮事故 1/3/4 都是「只替换了块的一部分」导致的。

### 7.1 ★★ 一个主动改进

**在生成破坏脚本后立刻校验所有锚点在源码里匹配（这次做了）** ——
发现 ③ 的 `continue;` 有 5 处，`replace` 只替换第一处 →
但因为第一处正是目标，结果正确。

**〔★ 若第一处不是目标，会误判〕**
→ 更严谨的做法是**用更长的上下文锚点**（本轮 ④ 就是这样修的）。

---

## 八、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| **★★★ `ValidateBackend` 的真实实现** | ⚠️ **未写** —— 需接 `NetUserGetInfo`（读 flags）+ `LookupAccountNameW`（解析 SID） |
| **★★★ 真实账号的真实行为** | ⚠️ 未验证（`validate_current` 只用 Mock 测过） |
| **★★ `UF_ACCOUNTDISABLE = 0x2`** | ⚠️ 值来自 codex 源码，**我方未实测** |
| **★ 空快照的退化风险** | ⚠️ 已记录，但**未在真实后端上验证是否真会为空** |
| **★ `validate_current` 在真实卸载流程中的位置** | ⚠️ 需真实 `prepare` → 改账号 → `finish` 的端到端测试（需提权） |

### 8.1 ★★★ 一个明确的新缺口

**`ValidateBackend` 只有 Mock 实现。**

**〔真实实现需要〕**
- `NetUserGetInfo`（`USER_INFO_1.usri1_flags`）→ 读 flags
- `LookupAccountNameW` → 解析 SID

**〔★ 但这两个都是只读调用〕**
→ **可能不需要提权** → **可能可以真实执行** → 值得下一项做。

**→ 记为 G15。**

---

## 九、下一步

**剩余缺口（6 个 + 1 新增）：**
| # | 缺口 | 优先级 |
|---|---|---|
| **G15** | **`ValidateBackend` 真实实现**（只读调用，可能不需提权） | **高** ← 本项新增 |
| G5 | H1 提权场景 ACL | 中 |
| G7 | U1 提权检测/安装锁/COM | 中 |
| G4 | S1 helper 签名校验 | 低 |
| G8 | S4 `COMPUTERNAME` 脱敏 | 低 |
| G9 | S4 错误码 24 vs 22 | 低 |
| G10 | H3 `wait_for_complete_frame` | 低 |

**~~G6~~ 本项已修复。**
