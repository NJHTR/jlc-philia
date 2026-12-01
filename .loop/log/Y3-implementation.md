# Y3 实现日志：`network_access` 字段的完整语义与传递链

**日期**：阶段二第 16 项（第 1 层第 8 项 = 第 1 层完成）
**设计文档**：`.loop/fusion/design/Y3.md`
**源码依据**：`codex-rs/protocol/src/protocol.rs`
- `:1252`（`NetworkAccess` 枚举）
- `:1279`（`ReadOnly.network_access: bool`）
- `:1288`（`ExternalSandbox.network_access: NetworkAccess`）
- `:1303`（`WorkspaceWrite.network_access: bool`）

---

## 一、★★★ 从源码读出的一个**真实不一致**

```text
ReadOnly        { network_access: bool }            // protocol.rs:1279
ExternalSandbox { network_access: NetworkAccess }   // protocol.rs:1288  ← 枚举！
WorkspaceWrite  { network_access: bool }            // protocol.rs:1303
```

**→ 同一个字段名在不同变体里接受不同的 JSON 类型：**

```json
{"type":"read-only","network_access":true}              // 布尔
{"type":"external-sandbox","network_access":"enabled"}  // 字符串！
```

**〔后果〕**
客户端极易写错，且错误信息不清晰（"invalid type: string, expected bool"）。

### 1.1 ★★ 我方改进：统一为 `NetworkAccess`，**同时接受旧布尔形式**

```rust
pub struct FlexibleNetworkAccess(pub NetworkAccess);   // 自定义 Deserialize
```

**接受四种形式：**

| 输入 | 结果 |
|---|---|
| `true` | `Enabled` |
| `false` | `Restricted` |
| `"enabled"` | `Enabled` |
| `"restricted"` | `Restricted` |
| （缺失） | `Restricted`（fail-safe） |

**〔为什么必须兼容布尔〕**
codex 的 `read-only`/`workspace-write` 用布尔 → 已有的配置文件会写成布尔 →
若不兼容，**旧配置全部解析失败**。

**有测试 `flexible_accepts_bool_true/false` + `old_policy_with_bool_network_access_parses`
+ 破坏场景⑥（去掉布尔兼容 → 3 个测试抓到）。**

---

## 二、★★★★★ 本项最重要的语义：**意图 ≠ 现实**

### 2.1 实测依据

`probe_wfp_filter` / `probe_acl_wfp` 已证明：
**unelevated 装不了 WFP**（`FwpmFilterAdd0` → **5 = ACCESS_DENIED**）。

### 2.2 由此产生三种状态

```rust
pub enum NetworkStatus {
    Allowed,
    DeniedAndEnforced,        // 禁止且真的强制了
    DeniedButNotEnforced,     // ★★★ 意图禁止但未强制 → 网络实际仍可用
}
```

**〔为什么要三态而不是「允许/禁止」两态〕**
「禁止」有两种：
- **真的禁止**（有强制机制）
- **意图禁止但没强制**（无机制 → 实际仍可上网）

**→ 两态会把后者错误报告成「已禁止」→ 谎报安全。**

### 2.3 诚实的解释文案

```rust
Self::DeniedButNotEnforced => {
    "⚠️ 网络访问**意图**被禁止，但**没有强制机制**（WFP 未安装）—— \
     命令实际上仍可访问网络。".to_string()
}
```

**有测试 `denied_but_not_enforced_explain_is_honest`（断言含 `⚠️` + 「没有强制机制」
+ 「仍可访问网络」）+ 破坏场景⑤（改成「网络访问已被禁止」→ 立即被抓）。**

---

## 三、★★★ `network_enforcement` 字段（codex 没有）

```rust
pub enum NetworkEnforcement {
    #[default] None,
    Wfp,
    Unknown,
}
```

**〔为什么必须有（codex 没有）〕**
实测 unelevated 装不了 WFP。若 Rust 侧不区分「谁在强制」，它可能：
- 尝试装 WFP → 失败 → 报错（但网络其实没被强制）
- 或假装装了 → **谎报安全**

**→ 传 `network_enforcement` 让执行层知道「该不该尝试装 WFP」。**

### 3.1 ★★ `Unknown` 不该尝试装 WFP

```rust
pub fn should_install_wfp(&self) -> bool {
    matches!(self, Self::Wfp)      // ★ 只有明确 Wfp 才尝试
}
```

**〔为什么 `Unknown` 不尝试〕**
避免 unelevated 下必然失败的调用。
且「不确定」必须偏向「未强制」（诚实方向）。

**有测试 `enforcement_should_install_wfp_only_for_wfp` + `restricted_with_unknown_is_not_enforced`
+ 破坏场景④（把 Unknown 也当已强制 → 2 个测试抓到）。**

---

## 四、★★★ TS → Rust 映射的三条规则

| TS 策略 | `network_access` | `enforcement` | 理由 |
|---|---|---|---|
| `Deny` | `Restricted` | `None` | 靠受限令牌无网络能力 |
| `AllowAll` | `Enabled` | `None` | 不需要强制 |
| **`AllowHosts`** | **`Restricted`** ★ | **`None`** ★ | **见下** |

### 4.1 ★★★ 为什么 `AllowHosts` 映射为 `Restricted` 而非 `Enabled`

```text
白名单需要 WFP 才能实现（按主机过滤）。
WFP 装不了 → 白名单无法实现。
→ 保守降级为**全禁**（不是全允许）。
```

**〔若标 `Enabled` 会怎样〕**
那是**谎报**「网络开着但没强制白名单」→ 用户以为只有 a.com 能访问，
实际**所有主机都能访问**。

**〔若标 `Wfp` 会怎样〕**
谎报「已强制」→ 用户以为白名单生效，实际完全没装。

**→ `Restricted + None` 是唯一诚实的组合** →
状态报告为 `DeniedButNotEnforced`（想禁但没强制）。

**有三个测试钉住：`ts_allow_hosts_maps_to_restricted_not_enabled` /
`ts_allow_hosts_status_is_honest` / `ts_policy_end_to_end`
+ 破坏场景②③。**

---

## 五、★★ 旧 policy.json 兼容

```json
// 旧格式（无网络字段）
{"workspace": "C:\\ws", "write_scope": "workspace"}
```

**新代码解析 → `network_access = Restricted`（更严）**

**〔安全方向正确〕**
旧 policy 从「无网络概念」变成「禁网」——
**比原来更严，不会放宽**。

**有测试 `old_policy_without_network_fields_parses` + 破坏场景⑧
（把默认改成 `Enabled` → 3 个测试抓到）。**

---

## 六、测试（32 个）

| 组 | 数量 | 覆盖 |
|---|---|---|
| `NetworkEnforcement` | 3 | 默认 None / **只有 Wfp 才尝试装** / serde kebab |
| **`FlexibleNetworkAccess`** | 9 | 接受 bool true/false / 接受字符串 / **拒未知字符串** / 拒数字 / 拒 null / 默认 Restricted / 序列化为字符串 |
| **`NetworkFields` 语义** | 6 | Allowed / **Restricted+None → DeniedButNotEnforced** / Restricted+Wfp → 已强制 / **Unknown 不算强制** / 诚实解释 / 正面解释 |
| **TS 映射** | 5 | Deny / AllowAll / **AllowHosts→Restricted** / AllowHosts 状态诚实 / 默认 |
| **兼容** | 5 | 旧 policy / **旧布尔形式** / 新字符串形式 / allow_hosts / 往返 |
| serde | 2 | 默认往返 / 省略空字段 |
| 端到端 | 1 | TS → 序列化 → 解析 |

---

## 七、破坏验证（`break-test-y3.cjs`）

**9 场景全部断言失败 + 无害改动通过 + 文件完整性通过（首次即全绿）**

| # | 破坏 | 抓到者 |
|---|---|---|
| **①** | **无强制也报告「已强制」** | 3 个测试 |
| **②** | **allow-hosts 映射为 Enabled** | 3 个测试 |
| **③** | **allow-hosts 标 Wfp** | 2 个测试 |
| **④** | **Unknown 当作已强制** | 2 个测试 |
| ⑤ | 未强制时解释不警告 | 1 个测试 |
| ⑥ | 不兼容 bool 形式 | 3 个测试 |
| ⑦ | 未知字符串静默默认 | 1 个测试 |
| **⑧** | **旧 policy 默认允许网络** | 3 个测试 |
| ⑨ | 空 allow_hosts 不省略 | 1 个测试 |
| ⑩ | 只改注释 | ✅ 不误报 |

---

## 八、构建产物检查

```text
[1] build --release    exit 0
[2] jlc-sandbox.exe (226 KB)
[3] --recon: exit=0, 612 字节
[4] lib 单测 377 passed
    no_reparse 集成 6 passed
    acl_mutex 集成 5 passed
```

---

## 九、★★★ 诚实标注：本项「禁网」仍然是空的

**和 Y2 一样的问题：**

| 输入 | 我们报告的状态 | 实际行为 |
|---|---|---|
| `Deny` | `DeniedButNotEnforced` | **仍可上网** |
| `AllowHosts` | `DeniedButNotEnforced` | **仍可上网（且不限主机）** |
| `AllowAll` | `Allowed` | 可上网 ✅ 一致 |

**→ 只有 `AllowAll` 的承诺与现实一致。**

**〔但我们没有谎报〕**
- `DeniedButNotEnforced` 的名字就是「禁了但没强制」
- `explain()` 明说「命令实际上仍可访问网络」
- 破坏场景①⑤ 专门防止把这一态包装成「已强制」

**→ 这是「如实告知能力边界」，不是「实现了禁网」。**

**〔W1 落地后〕**
`network_enforcement = Wfp` 生效 → `DeniedAndEnforced` → 承诺与现实一致。

---

## 十、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| **真实 WFP 强制** | ⚠️ 未实现（W1）→ `DeniedButNotEnforced` 是常态 |
| **`AllowHosts` 的白名单** | ⚠️ 完全未实现 → 降级为全禁（保守，如实标注） |
| **TS 侧 `networkToRust` 实现** | ⚠️ 本项只做了 Rust 侧映射逻辑；TS 侧函数未写 |
| WFP 在**提权**下能否装载 | 未实测（`probe_wfp_filter` 只测了 unelevated） |
| `network_proxy_restricting_sid` 的用法 | 字段已定义，但未接线（属 W1） |

### 10.1 ★ 第 1 层完成情况

```text
第 0 层  8/8  ✅
第 1 层  8/8  ✅   （A7 A8 I2 I4 I5 S1 Y2 Y3）
lib 单测 377 个
```

**第 1 层全部完成。**

### 10.2 ★★ 一个必须记录的横切结论

**第 1 层的多项（A8/I5/S1/Y2/Y3）都只有「逻辑层实现」，系统调用层为零。**

| 项 | 逻辑层 | 系统调用层 |
|---|---|---|
| A8 | ✅ 29 测试 + 8 破坏 | ⚠️ 零 |
| I5 | ✅ 27 测试 + 8 破坏 | ⚠️ 零 |
| S1 | ✅ 27 测试 + 6 破坏 | ⚠️ 零（未写 `ShellExecuteExW`） |
| Y2 | ✅ 30 测试 + 8 破坏 | N/A（纯数据） |
| Y3 | ✅ 32 测试 + 9 破坏 | N/A（纯数据） |

**→ 这批模块的验证强度是「逻辑正确 + 破坏验证有力」，但「能否真的改系统」未验证。**

**→ 必须在某一轮集中补齐系统调用层并实测。**
