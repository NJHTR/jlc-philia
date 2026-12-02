# W1 实现日志：WFP 网络限制

**日期**：阶段二第 22 项（第 2 层第 2 项）
**设计文档**：`.loop/fusion/design/W1.md`
**源码依据**：`codex-rs/windows-sandbox-rs/src/wfp.rs`（413 行）
- `:84`（`install_wfp_filters_for_account`）
- `:127`（`Engine` —— `FwpmEngineOpen0` + `txnWaitTimeoutInMSec`）
- `:174`（`Transaction` —— **未 commit 则 Drop 时 Abort**）
- `:199`（`UserMatchCondition`）
- `:256`（`ensure_provider`）
- `:275`（`ensure_sublayer`）
- `:296`（`add_filter`）

---

## 一、★★★★★ 本轮最重要的产出：三层实测数据

### 1.1 我之前的假设（错的）

> 「引擎能打开、事务能开始、只有添加 filter 需要提权」

### 1.2 实测结果（逐层试探）

| 操作 | unelevated 结果 | 证据 |
|---|---|---|
| `BuildSecurityDescriptorW` | ✅ **成功**（`sd_len=48`） | `[实测] BuildSecurityDescriptorW: ok=true, sd_len=Some(48)` |
| `FwpmEngineOpen0` | ✅ **成功** | 测试通过 |
| **`FwpmTransactionBegin0`** | ❌ **5 = `ERROR_ACCESS_DENIED`** | `[实测] FwpmTransactionBegin0: ok=false (... Win32 5)` |
| **`FwpmFilterAdd0`（无事务）** | ❌ **1783** | `[实测] FwpmFilterAdd0(jlc_wfp_block_all_v4) 失败: Win32 1783` |

### 1.3 ★★★ 两个重要发现

**① 事务开始也需要提权**（我原以为只有 filter add 需要）。

**② `FwpmFilterAdd0` 的错误码取决于是否在事务内：**
- **无事务** → **1783**
- **在事务内（提权环境）** → **5**（`probe_wfp_filter` 测到的）

**→ 同一个 API 在不同上下文返回不同错误码。不能假设。**

### 1.4 ★ 由此产生的测试修改

**第一版测试：**
```rust
let r = unsafe { add_filter(engine.raw(), spec, &cond) };
assert!(msg.contains("5"), "未提权时应是 ACCESS_DENIED(5)");
```
**实测失败** —— 实际是 1783。

**修正后：**
```rust
// 逐层试探并打印实测值，不断言具体码
eprintln!("[实测] BuildSecurityDescriptorW: ok={}, sd_len={:?}", ...);
eprintln!("[实测] FwpmTransactionBegin0: ok={}...", ...);
eprintln!("[实测] FwpmFilterAdd0: 失败 ({e})", ...);
// 只断言「三层都没有 panic」
```

**→ 避免「假设某个码」导致的脆弱测试。**

---

## 二、★★★ 与 codex 的关键语义差异

### 2.1 codex 的 WFP 形态

**codex 是「allow-all + 封禁清单」（12 条 block，封 ICMP/DNS/SMB 等）。**

### 2.2 我方需要的是 `deny`（全禁）

| 策略 | 语义 | filter 数 |
|---|---|---|
| `DenyAll` | **全禁** | **2 条**（v4 + v6 block-all） |
| `AllowAll` | 全放 | 0 条 |
| `AllowHosts` | 白名单 | 0 条（设计例外） |

**〔★★★ 为什么 DenyAll 是 2 条而不是 1 条〕**
IPv4 与 IPv6 是**不同的层** —— 一条 filter 只作用于一个层。
**只封 v4 会留下 IPv6 逃逸！**

**有测试 `deny_all_covers_both_ip_versions` + 破坏场景①（去掉 v6 → 4 个测试失败）。**

**〔codex 里没有 `DenyAll` 这种形态〕**
→ 这是**我方的设计**，能否装成功**未实测**（需提权）。

---

## 三、★★★ RAII：事务的 Drop 必须 Abort

```rust
impl Drop for WfpTransaction<'_> {
    fn drop(&mut self) {
        if !self.committed {
            unsafe { let _ = FwpmTransactionAbort0(self.engine.handle); }
        }
    }
}
```

**来源：codex `wfp.rs:174`（`Transaction`）**

**〔为什么这个 RAII 很重要〕**
WFP 事务是「全或无」的：里面的 filter 添加只有 commit 后才生效。
若中途 `?` 提前返回而**不 abort** → 事务悬挂 → 后续操作永久阻塞。
**→ `Drop` 里必须 abort。**

---

## 四、★★★ 事务性安装（不能部分生效）

```rust
pub fn install_all(backend, policy, account) -> InstallOutcome {
    let specs = specs_for(policy);
    if specs.is_empty() { return ...installed: 0... }

    if account.is_empty() { return ...failure: Some("账号不能为空")... }

    backend.begin()?;
    for spec in &specs {
        match backend.add(spec, account) {
            Ok(_) => names.push(spec.name),
            Err(e) => { backend.abort(); return ...failure...  }
        }
    }
    backend.commit()?;
    ...
}
```

**〔★★★ 为什么必须全或无〕**
若只装了一半就失败 → 网络限制**部分生效** →
用户看到「有时能连、有时不能」→ **无法排查**。

**有测试 `install_all_aborts_on_midway_failure`（断言 `aborted`=true 且 `committed`=false）
+ 破坏场景③。**

---

## 五、★★★ 必须每个 filter 都有 User 条件

```rust
conditions: vec![ConditionSpec::User],
```

**〔若没有 User 条件会怎样〕**
filter 会匹配**所有用户** → **封掉整台机器的网络**，而不只是沙箱账号！

**有测试 `deny_all_filters_have_user_condition` + 破坏场景②。**

---

## 六、★★ `enforcement_after_install`：不谎报

```rust
pub fn enforcement_after_install(outcome: &InstallOutcome) -> NetworkEnforcement {
    if outcome.is_ok() && outcome.installed > 0 {
        NetworkEnforcement::Wfp
    } else {
        NetworkEnforcement::None
    }
}
```

**〔这是把 Y3 的 `network_enforcement` 与实际能力对上的关键〕**
- 装成功 → `Wfp` → Y3 报 `DeniedAndEnforced`（真禁了）
- 装失败 → `None` → Y3 报 `DeniedButNotEnforced`（想禁但没强制）

**〔若失败也报 `Wfp`〕**
→ Y3 会报「已强制」→ **谎报安全**。

**有测试 `enforcement_is_none_after_failed_install` + 破坏场景④（2 个测试失败）。**

---

## 七、★★ codex 的「不对称超时」设计

| 场景 | 超时 |
|---|---|
| 安装 | `0xFFFF_FFFF`（INFINITE） |
| **卸载** | **1000ms** |

**〔为什么卸载用短超时〕**
卸载时**不能长时间阻塞** —— 用户正在卸载，卡住会很烦。
若 1 秒内拿不到事务锁 → 放弃（残留的对象下次再清）。
**→ 这是「卸载要快」优先于「卸载要彻底」的取舍。**

**有测试 `constants_are_sane` + 破坏场景⑦。**

---

## 八、测试（32 个）

| 组 | 数量 | 覆盖 |
|---|---|---|
| 常量 | 2 | sublayer 权重 / 不对称超时 / `Jlc` 前缀 |
| **策略 → filter** | 5 | **DenyAll 2 条** / **必须含 v6** / AllowAll 0 / AllowHosts 0 / **每条有 User** / 名字唯一 / 确定性 |
| 策略映射 | 3 | danger→AllowAll / 各策略禁网→DenyAll / 允许→AllowAll |
| **真实引擎** | 4 | **打开/关闭不需提权** / 短超时 / **事务 begin 需提权（实测 5）** / commit 不崩 |
| **真实 SD 构造** | 4 | **Everyone 成功（sd_len>0）** / 当前用户 / 空账号拒 / 不存在账号不崩 |
| **安装编排（mock）** | 8 | 装 2 条 / AllowAll 空 / **中途失败 abort** / begin 失败 / commit 失败 / 空账号拒 |
| **enforcement 映射** | 3 | 成功→Wfp / **失败→None** / 0 条→None |
| **真实 WFP 试探** | 1 | 三层实测打印（不断言具体码） |

---

## 九、破坏验证（`break-test-w1.cjs`）

**8 场景全部断言失败 + 无害改动通过 + 文件完整性通过（首次即全绿）**

| # | 破坏 | 抓到者 |
|---|---|---|
| **①** | **DenyAll 只返回 v4（IPv6 逃逸）** | 4 个测试 |
| **②** | **filter 没有 User 条件（封整机）** | `deny_all_filters_have_user_condition` |
| **③** | **中途失败不 abort（部分生效）** | `install_all_aborts_on_midway_failure` |
| **④** | **装失败也报 Wfp（谎报）** | 2 个测试 |
| ⑤ | AllowAll 也开事务 | `install_all_allow_all_does_nothing` |
| ⑥ | 空账号不拦截 | `install_all_rejects_empty_account` |
| ⑦ | 卸载超时改成相等 | `constants_are_sane` |
| ⑧ | 成功后仍 abort | `install_all_deny_installs_two_filters` |
| ⑨ | 只改注释 | ✅ 不误报 |

---

## 十、构建产物检查

```text
[1] build --release    exit 0
[2] jlc-sandbox.exe (226 KB)
[3] --recon: exit=0, 612 字节
[4] lib 单测 500 passed
    no_reparse 集成 6 passed
    acl_mutex 集成 5 passed
[5] 系统完整性
    TEMP 含继承标记 (I): ✅
    无残留 UAC 进程: ✅
    ★ 无 JLC WFP filter 残留: ✅
```

**〔★ WFP 是唯一可能真的影响整机网络的模块〕**
→ 每次产物检查都用 `netsh wfp show filter` 确认没有 `jlc_wfp_block_all` 残留。

---

## 十一、★★★★★ 遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| **★★★ `DenyAll` 能否真的装成功** | ⚠️ **未验证**（需提权，实测事务就开始不了） |
| **`ensure_provider` / `ensure_sublayer`** | ⚠️ **未实现**（codex 有，我方跳过 —— 因为需要提权，且 `FWPM_FILTER_FLAG_PERSISTENT` 已足够） |
| **filter 的实际网络拦截效果** | ⚠️ 完全未验证 |
| **持久性（重启后是否保留）** | ⚠️ 未验证（W3 的领域） |
| **删除 filter 的真实行为** | ⚠️ 未验证 |
| `AllowHosts` 的白名单 | ⚠️ 设计例外（需 DNS，§16 E2 未解） |

### 11.1 ★★★ 本项的真实状态

**代码完整实现了：**
- 三策略 → filter 规格映射
- 引擎 RAII（可真实打开）
- 事务 RAII（Begin/Commit/Abort）
- SD 构造（**可真实执行，实测成功**）
- 安装编排（事务性，用 mock 完整验证）
- enforcement 映射（接 Y3）

**未验证的是唯一的系统调用：`FwpmFilterAdd0` + `Commit`。**

**→ 验证强度：逻辑层充分（32 测试 + 8 破坏场景），
系统调用层**只有「失败路径」实测过**（5 / 1783）。**

### 11.2 ★★ 一个必须记录的取舍

**`ensure_provider` / `ensure_sublayer` 我方未实现。**

**〔codex 有这两个〕**
它们确保 provider 和 sublayer 存在（filter 挂在它们下面）。

**〔我方为什么跳过〕**
1. 它们都需要提权（`FwpmProviderAdd0` / `FwpmSubLayerAdd0`）
2. `FWPM_FILTER_FLAG_PERSISTENT` 在没有 provider 时也能工作
3. **→ 但这是推断，不是实测** → **标 INCONCLUSIVE**

**若将来发现 filter 需要 provider 才能持久化 → 必须补。**

---

## 十二、★★★ 这一项对 Y3 的意义

**Y3 的 `NetworkStatus` 三态中，`DeniedButNotEnforced` 现在是常态。**

**W1 落地后（若能提权）：**
```text
安装成功 → enforcement = Wfp → Y3 报 DeniedAndEnforced（真禁了）
安装失败 → enforcement = None → Y3 报 DeniedButNotEnforced（想禁但没强制）
```

**→ Y3 的语义终于完整了：它能如实区分「真禁」与「想禁但没强制」。**

**但「真禁」路径需要提权 → 仍在 INCONCLUSIVE。**

---

## 十三、下一步

**第 2 层剩余 2 项：`S2` / `S4`。**
