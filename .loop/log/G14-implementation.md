# G14 实现日志：真实 `PersistentBackend`（WFP 安装链路闭环）

**日期**：阶段二第 46 项
**来源缺口**：**G14**（`ensure_filter` 只有 Mock 实现）
**源码依据**：`codex-rs/windows-sandbox-rs/src/wfp.rs`
- `:132`（`Engine::open`）
- `:256`（**`ensure_provider`** → `FwpmProviderAdd0`）
- `:265`（`FWPM_PROVIDER_FLAG_PERSISTENT`）
- `:271`（**`ALREADY_EXISTS` 幂等**）
- `:275`（**`ensure_sublayer`** → `FwpmSubLayerAdd0`）
- `:285`（`FWPM_SUBLAYER_FLAG_PERSISTENT`）
- `:286`（`providerKey: &PROVIDER_KEY`）
- `:288`（`weight: 0x8000`）
- `:296`（`add_filter`）
- `:311`（`FWPM_FILTER_FLAG_PERSISTENT`）
- `:375`（`delete_filter_if_present`）

---

## 一、★★★ 修的是什么

### 1.1 缺口的确切形态

**实测确认（用 grep 扫全库）：**
```text
FwpmProviderAdd0  → 只出现在 import 行，**从未被调用**
FwpmSubLayerAdd0  → 只出现在 import 行，**从未被调用**
```

**〔意味着〕**
`wfp_persistent.rs` 有完整的**编排逻辑**（依赖顺序、事务、幂等、13+ 个测试），
`wfp.rs` 有完整的 **filter 构造**（`add_filter`），
**但两者之间的「谁来真正建 provider/sublayer」从未实现。**

**→ 整个 WFP 安装链路**从未真正跑通过**。**

### 1.2 修法

新建 `sandbox/src/wfp_backend.rs`（439 行），实现 `PersistentBackend`：

```rust
pub struct WfpPersistentBackend {
    engine: Option<HANDLE>,
    session_flags: u32,
    in_transaction: bool,
}

impl PersistentBackend for WfpPersistentBackend {
    fn open_engine(&mut self, txn_timeout_ms: u32) -> Result<u32, String>
    fn ensure_object(&mut self, kind, key) -> Result<(), String>       // Provider / Sublayer
    fn ensure_filter(&mut self, spec, account, provider_key, sublayer_key) -> Result<(), String>
    fn delete_object(&mut self, kind, key) -> Result<(), String>
    fn begin / commit / abort
}
```

---

## 二、★★★★★ 三个必须照抄的细节

### 2.1 `RPC_C_AUTHN_WINNT`（**实测发现的陷阱**）

**〔第一版）** 我写了：
```rust
FwpmEngineOpen0(PCWSTR::null(), 0, None, Some(&session), &mut engine)
```

**〔实测〕`Win32 50`（`ERROR_NOT_SUPPORTED`）。**

**〔修正〕** 照 `wfp.rs:330`：
```rust
FwpmEngineOpen0(
    PCWSTR::null(),
    windows::Win32::System::Rpc::RPC_C_AUTHN_WINNT,   // ★ 不是 0
    None,
    Some(&session),
    &mut engine,
)
```
**→ 引擎成功打开。**

**〔★ 教训〕**
「传 0 应该等价于默认」是**错的假设** —— 必须与已验证的实现对齐。

### 2.2 持久会话 `flags = 0`

**来源：codex `:132` + 我方 `wfp.rs:318-323`**

```rust
session.flags = 0;   // ★ 不要 FWPM_SESSION_FLAG_DYNAMIC
```

**〔为什么〕** `DYNAMIC` = 退出时自动删除所有对象 → **那就不是「持久」了**。

**〔★ 有测试 `session_flags_are_zero_for_persistent_install` 真实断言〕**

### 2.3 幂等码 `FWP_E_ALREADY_EXISTS`

**来源：codex `:271`**

```rust
ensure_success_or(code, "FwpmProviderAdd0", &[FWP_E_ALREADY_EXISTS])
```

**〔为什么必须〕**
第二次安装时 provider 已存在 →
若不把 `ALREADY_EXISTS` 当成功 → **第二次安装永远失败**。

**→ 这是「可重复运行」的前提。**

**〔★ 码值 `0x8032_0009` 来自 codex 源码，我方未实测 —— 如实标注 INCONCLUSIVE〕**

---

## 三、★★★ 三个「先检查」的防御

| 位置 | 检查 | 为什么 |
|---|---|---|
| `ensure_object` / `ensure_filter` / `delete_object` | 引擎未打开 → **报错** | 否则会「静默成功」，以为装好了实际没做 |
| `begin` | 已 in_transaction → **报错** | 否则 WFP 状态机混乱 |
| `commit` | 没 in_transaction → **报错** | 否则调 `FwpmTransactionCommit0` 得到晦涩的 WFP 错误码 |

**〔★ 这三个都有测试，且断言的是**错误信息**而不是 `is_err()`〕**

---

## 四、★★★ `ensure_filter` 的实现（核心）

```rust
fn ensure_filter(&mut self, spec: &FilterSpec, account: &str, _: ObjectKey, _: ObjectKey) -> Result<(), String> {
    let engine = self.engine.ok_or(...)?;

    /* ① ★ 先按 key 删（幂等：NOT_FOUND 算成功） */
    wfp::delete_filter_by_key(engine, &spec.key)?;

    /* ② 构造用户条件 */
    let user_cond = UserMatchCondition::for_account(account)?;

    /* ③ 装（复用 wfp.rs 的 add_filter，它已用固定 provider/sublayer key） */
    wfp::add_filter(engine, spec, &user_cond)?;

    Ok(())
}
```

**〔★ 为什么用「先删再装」〕** 照 codex `:93` ——
filter 的条件可能变了（账号变了、策略变了）→
只跳过会留下**旧条件**的 filter → 网络限制作用于错误的账号。

**〔★★ `ensure_object(Filter, key)` 现在明确报错〕**
```rust
ObjectKind::Filter => Err(format!(
    "★★ filter 必须用 ensure_filter（需要完整规格），不要用 ensure_object: {key}"
))
```
**→ 防止调用方退回「只传 key」的旧路径（那是 G11 修掉的缺陷）。**

---

## 五、★★★ `guid` 转换共用（防漂移）

```rust
fn guid_from_object_key(key: &ObjectKey) -> GUID {
    wfp::guid_from_object_key(key)   // ★ 共用同一个函数
}
```

**〔为什么）** 若两处各写一份 → 字节序很容易搞错 →
装和删用不同的 GUID → **对象永远删不掉**。

**〔★ 为此把 `wfp.rs` 的 `guid_from_object_key` 从私有改为 `pub`〕**
**〔★ 有测试 `guid_conversion_is_shared_with_wfp_module`〕**

---

## 六、测试（816 个，新增 22 个）

| 组 | 数量 | 覆盖 |
|---|---|---|
| **常量** | 2 | `ALREADY_EXISTS`/两个 `NOT_FOUND` 码值 + 互不相同 |
| **`ensure_success_or`** | 4 | 0 成功 / 允许码成功 / 不允许码报错（含操作名+码值）/ **访问被拒(5) 不被吞** |
| **guid** | 2 | **与 wfp.rs 共用同一函数** / provider≠sublayer |
| **后端状态** | 8 | 初始无引擎 / 未开引擎 4 个入口都报错 / commit 无 begin / **commit 有引擎无事务** / abort 静默 / begin 重复 |
| **★★★★★ 真实引擎** | 3 | **`FwpmEngineOpen0` 真实成功** / **持久 flags = 0** / 打开幂等 |
| **★★ 提权边界** | 1 | `FwpmTransactionBegin0` 无提权 → 报错（如实断言） |
| **包装函数** | 2 | `install_with_real_backend` 无提权报错 / `remove_with_real_backend` 幂等 |

**〔★ 真正可执行的部分〕**
- `FwpmEngineOpen0` **真实执行成功**（不需提权）
- `ensure_success_or` 全部逻辑
- guid 转换往返
- 所有前置检查

**〔★ 不可执行的部分〕**
`FwpmProviderAdd0` / `FwpmSubLayerAdd0` / `FwpmTransactionBegin0` / `FwpmFilterAdd0` → **需提权**。

---

## 七、破坏验证（`break-test-g14.cjs`）

| # | 破坏 | 结果 |
|---|---|---|
| **①** | **EngineOpen 传 0** | ✅ 真实抓到（Win32 50） |
| **②** | **持久 flags 改成 DYNAMIC** | ✅ 3 个测试 |
| **③** | 幂等码不允许 `ALREADY_EXISTS` | ✅ **符合预期不可观测** |
| **④** | **访问被拒(5) 被吞掉** | ✅ |
| **⑤** | **未开引擎静默返回** | ✅（见 §8.1） |
| **⑥** | 重复 begin 不报错 | ✅ **符合预期不可观测** |
| **⑦** | guid 自写一份（字节序错） | ✅ 进程异常 |
| **⑧** | **commit 前不检查 begin** | ✅（见 §8.2） |
| ⑨ | 只改注释 | ✅ 不误报 |

### 7.1 ★★★ ⑤ 的两次修正（重要教训）

**〔第一版）脚本报「22 passed」→ 看起来没抓到。**

**〔手工验证〕** 我单独注入 ⑤ 的破坏并跑测试：
```text
test wfp_backend::tests::ensure_object_without_engine_is_err ... FAILED
thread panicked: ★★★ 错误必须是「引擎未打开」而不是系统调用失败: FwpmProviderAdd0 失败: Win32 2150760476
```

**→ 测试**确实抓到了**！**

**〔真正的根因〕** 脚本里的锚点是：
```js
"        let engine = self\n            .engine\n            .ok_or_else(|| \"引擎未打开\".to_string())?;"
```
而源码是：
```rust
.ok_or_else(|| "引擎未打开（先调 open_engine）".to_string())?;
```
**→ 少了「（先调 open_engine）」→ `replace` 不匹配 → 破坏根本没注入。**

**〔★ 教训〕**
「破坏验证没抓到」有两种可能：
1. **测试真没覆盖**（需补测试）
2. **破坏没注入**（锚点不匹配，脚本 bug）

**→ 必须先手工注入验证一次，才能区分这两者。**

**〔这正是「核验脚本报错先怀疑脚本本身」在破坏验证上的应用〕**

### 7.2 ★★ ③⑥ 为什么是真不可观测

| 场景 | 为什么不可观测 |
|---|---|
| **③** | `FwpmProviderAdd0` 需提权 → `ensure_object(Provider)` 真实路径跑不到 |
| **⑥** | `in_transaction` 只有第一次 `begin` 成功后才为 true → 而 `FwpmTransactionBegin0` 需提权 |

**〔★ 但它们的逻辑层已覆盖〕**
- ③：`ensure_success_or` 有 3 个直接单测 + 码值断言
- ⑥：`begin_twice_is_err`（有提权时验证，无提权跳过）

### 7.3 ★★ ⑧ 被补测试抓到（第一次没抓到）

**〔第一次）** `commit_without_begin_is_err` 只测「无引擎」的情况 →
去掉 `in_transaction` 检查后，仍然先报「引擎未打开」→ 测试通过。

**〔补的测试〕** `commit_without_begin_but_with_engine_is_err` ——
**先真实打开引擎**（不需提权），再 commit →
断言错误含「没有进行中的事务」。

**→ 补完立即抓到。**

---

## 八、★★★★★ 两次工程事故

### 8.1 替换时多插入一个 `}`

**〔现象〕** `unexpected closing delimiter`。

**〔根因〕** 我的替换块末尾加了 `    }`，但原块的 `}` 已经存在 → **多一个**。

**〔修复〕** 打印 631-633 行确认后 `splice(632, 1)`。

**〔★ 又一次「打印边界再删」的实践〕**

### 8.2 锚点缺字符（见 §7.1）

**〔教训〕** 见 §7.1 —— **破坏验证的「没抓到」必须先区分「测试缺口」与「锚点 bug」。**

---

## 九、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| **★★★ `FwpmProviderAdd0` 的真实调用** | ⚠️ **未执行**（需提权） |
| **★★★ `FwpmSubLayerAdd0` 的真实调用** | ⚠️ 同上 |
| **★★★ `FwpmTransactionBegin0`** | ⚠️ **实测无提权 → 5**（已记录） |
| **★★★ `FwpmFilterAdd0` 在 provider 存在时是否成功** | ⚠️ 未实测（需提权） |
| **★★ `FWP_E_ALREADY_EXISTS = 0x80320009`** | ⚠️ 码值来自 codex 源码，**我方未实测** |
| **★ 端到端安装/卸载** | ⚠️ 未执行（需提权） |
| **★ `FwpmEngineClose0` 的幂等** | ⚠️ 未验证（重复关闭可能出错） |

### 9.1 ★★ 一个如实的总体判断

**G14 把「从未被调用的三条系统调用」接上了。**

**〔现在的状态〕**
- ✅ 引擎打开：**真实成功**（不需提权）
- ✅ 对象构造：完整（provider/sublayer/filter 的字段全部照 codex）
- ✅ 幂等语义：完整
- ✅ 事务编排：完整
- ❌ **实际写入系统**：需提权，**未执行**

**→ 从「逻辑层完整但无法执行」进步到「逻辑层完整 + 引擎层真实执行 + 写入层待提权」。**

**〔★ 但仍不能声称「生产可用」〕**
真正的端到端（装 2 条 filter + 卸载）**从未跑过**。

---

## 十、下一步

**剩余缺口（8 个）：**
| # | 缺口 | 优先级 |
|---|---|---|
| G3 | A7 状态文件未加保护 ACL | 中 |
| G5 | H1 提权场景 ACL | 中 |
| G6 | U1 `validate_current()` | 中 |
| G7 | U1 提权检测/安装锁/COM | 中 |
| G4 | S1 helper 签名校验 | 低 |
| G8 | S4 `COMPUTERNAME` 脱敏 | 低 |
| G9 | S4 错误码 24 vs 22 | 低 |
| G10 | H3 `wait_for_complete_frame` | 低 |

**~~G14~~ 本项已修复。**
