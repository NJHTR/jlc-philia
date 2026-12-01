# Y2 实现日志：`external-sandbox` 策略变体

**日期**：阶段二第 15 项（第 1 层第 7 项）
**设计文档**：`.loop/fusion/design/Y2.md`
**源码依据**：`codex-rs/protocol/src/protocol.rs`
- `:1252`（`NetworkAccess` 枚举）
- `:1285`（`ExternalSandbox` 变体 + 注释）
- `:1419`（`has_full_disk_write_access`）
- `:1425`（`has_full_network_access`）
- `:1436`（`get_writable_roots_with_cwd`）

---

## 一、★★★ codex 的注释就是本模式的完整定义

```rust
/// Indicates the process is already in an external sandbox. Allows full
/// disk access while honoring the provided network setting.
#[serde(rename = "external-sandbox")]
ExternalSandbox {
    /// Whether the external sandbox permits outbound network traffic.
    #[serde(default)]
    network_access: NetworkAccess,
},
```

---

## 二、★★★ 与 `danger-full-access` 的唯一区别（源码逐行对照）

| 方法 | `DangerFullAccess` | `ExternalSandbox` |
|---|---|---|
| `has_full_disk_write_access` | `true` | `true`（**相同**） |
| `has_full_network_access` | **`true`（恒）** | **`network_access.is_enabled()`**（尊重配置） |
| `get_writable_roots_with_cwd` | `Vec::new()` | `Vec::new()`（相同） |

**→ 两者在磁盘上完全相同，唯一区别是网络。**

**有测试 `external_and_danger_differ_only_in_network` 直接断言这个关系**（磁盘相同、网络不同）。

---

## 三、★★ `NetworkAccess` 用枚举而不是 `bool`

来源：codex `protocol.rs:1252`

```rust
pub enum NetworkAccess {
    #[default]
    Restricted,      // ← 默认「限制」
    Enabled,
}
```

**〔为什么比 `bool` 好〕**
1. **默认值更安全**：`#[default] Restricted` —— fail-safe
2. **可扩展**：将来可加 `ProxyOnly` 而不破坏兼容
3. **序列化更明确**：`"restricted"` / `"enabled"` 比 `false` / `true` 易读

**有测试 `network_access_default_is_restricted` + 破坏场景①（改成 fail-open）。**

---

## 四、★★★ 诚实性核心：给用户的「责任移交」告知

### 4.1 为什么必须有（codex 没有）

用户选 `external-sandbox` 就是**放弃了我们的文件隔离**。
若不明确告知，他可能以为还有保护。

### 4.2 ★★★ 最重要的一条：**必须承认 W1 未实现**

```rust
risks.push(
    "⚠️ 本版本**尚未实现网络限制**（W1/WFP 未落地）—— \
     network_access=restricted 目前**不会真的禁网**。"
);
```

**〔为什么这条是安全关键〕**
用户选 `external-sandbox` + `network_access=restricted`，
以为「文件放开但网络被禁」。

**但我们的网络限制（W1/WFP）尚未实现** → 网络**根本没有被禁**。

**→ 若不明说，这是虚假的安全承诺。**

**有测试 `external_sandbox_notice_admits_w1_not_implemented` + 破坏场景⑧
（改成虚假承诺「会禁止网络访问」→ 立即被抓到）。**

### 4.3 两种模式的告知措辞不同

| 模式 | 放弃什么 |
|---|---|
| `danger-full-access` | **全部**保护（文件 + 网络） |
| `external-sandbox` | **文件**保护；网络设置**保留意图**（但当前不生效） |

**→ 措辞必须准确，否则用户误解。**

---

## 五、★★★ 未知策略必须报错，不能静默降级

```rust
pub fn parse_policy_name(name: &str, ...) -> Result<SandboxPolicy, String> {
    match name {
        "danger-full-access" => ...,
        "read-only" => ...,
        "external-sandbox" => ...,
        "workspace-write" => ...,
        other => Err(format!("未知的沙箱策略 {other:?} ...（**不静默降级**）")),
    }
}
```

**〔为什么静默降级危险〕**
若未知名字静默降级到 `danger-full-access`（或任何默认）：
**用户以为设了隔离，实际没有** → 安全风险。

**有测试 `parse_rejects_unknown_without_silent_fallback` + `parse_is_case_sensitive`
+ 破坏场景⑥（改成降级到 DangerFullAccess → 2 个测试抓到）。**

---

## 六、★ 容器检测：诚实标注为不可靠

```rust
pub enum ContainerDetection {
    DetectedInContainer { signals: Vec<String> },
    NotDetected,          // ★ 注意：这**不能证明**不在容器里
    Unknown { reason: String },
}
```

**〔诚实标注〕**
常见检测手段（`/.dockerenv`、`CONTAINER` 环境变量）都可被伪造/删除。
**Windows 上没有可靠的容器检测方式。**

**→ 只能作为**提示**，绝不能作为安全判据。**

**〔提示逻辑〕**
- 检测到容器 + 未用 external → 推荐用 external
- **未检测到容器 + 用了 external → 警告「等同于无文件隔离」**

**有测试 `container_hint_warns_when_using_external_outside_container`。**

---

## 七、测试（30 个）

| 组 | 数量 | 覆盖 |
|---|---|---|
| NetworkAccess | 3 | **默认 Restricted** / is_enabled / serde kebab |
| **核心语义** | 7 | **external 有完整磁盘** / **external 尊重网络** / **danger 恒允许** / **两者只差网络** / read-only 与 workspace 无完整磁盘 / read-only 尊重网络 / workspace 返回根 |
| 派生 | 2 | skips_file_confinement / 策略名 kebab |
| serde | 5 | external tag / 从 codex JSON 解析 / **省略 network 默认 Restricted** / danger tag / 四策略往返 |
| 解析 | 3 | 已知名 / **拒绝未知不降级** / 大小写敏感 |
| **告知** | 4 | danger 必须提示 / **external 必须提示** / **承认 W1 未实现** / 允许网络时省略该条 / 安全模式不提示 |
| 容器检测 | 5 | 空信号 / 非空 / 推荐 / **警告** / 匹配时静默 |

---

## 八、破坏验证（`break-test-y2.cjs`）

**8 场景全部断言失败 + 无害改动通过 + 文件完整性通过**

| # | 破坏 | 抓到者 |
|---|---|---|
| **①** | **NetworkAccess 默认改 Enabled（fail-open）** | 2 个测试 |
| **②** | **external 恒允许网络（丢失唯一区别）** | 3 个测试 |
| ③ | danger 改成恒 false | 2 个测试 |
| ④ | external 没有完整磁盘权限 | 2 个测试 |
| ⑤ | 去掉 serde default | 1 个测试 |
| **⑥** | **未知策略静默降级** | 2 个测试 |
| ⑦ | external 不要求提示 | 1 个测试 |
| **⑧** | **提示不承认 W1 未实现（虚假承诺）** | 1 个测试 |
| ⑨ | 只改注释 | ✅ 不误报 |

---

## 九、★★ 一次真实的残留状态（中断导致）

**现象**：第一次跑破坏验证时工具调用被中断，之后重跑发现场景⑨「锚点不匹配」。

**〔根因〕**
场景⑨ 把第一行注释改成「注释改了」，
**中断发生在 `finally` 恢复之前** → 文件残留了被改的注释。

**〔处置〕**
1. 先确认源文件完整性（跑测试 → 30 passed）
2. 发现第一行是「注释改了」→ 修复回原文
3. 重跑破坏验证 → 全绿

**〔教训〕**
破坏验证会**临时修改源文件**。
若进程被中断（工具超时/用户取消），`finally` 可能不执行 → **源文件残留改动**。
**→ 每次中断后必须先检查源文件状态，不能假设 `finally` 一定跑了。**

---

## 十、构建产物检查

```text
[1] build --release    exit 0
[2] jlc-sandbox.exe (226 KB)
[3] --recon: exit=0, 612 字节
[4] lib 单测 345 passed
    no_reparse 集成 6 passed
    acl_mutex 集成 5 passed
```

---

## 十一、★★★ 本项最重要的一节：诚实标注「此模式当前价值为空」

| 需求 | `danger-full-access` | `external-sandbox` |
|---|---|---|
| 不套文件限制 | ✅ | ✅ |
| **保留网络禁** | ❌（也放开） | ✅ **意图保留** |

**〔但我们的网络限制根本不存在（W1 未实现，unelevated 装不了 WFP）〕**
**→ 所以现在做 `external-sandbox`，它唯一的价值（分离网络）是空的。**

**〔那为什么还要做〕**

| # | 理由 |
|---|---|
| ① | 场景真实存在（容器内运行），且 `danger-full-access` 无法表达「文件放开但网络禁」 |
| ② | 一旦 W1（WFP）落地，这个模式**立刻有价值** |
| ③ | **不做会让策略表不完整** —— 将来加会破坏兼容 |
| ④ | 实现成本低 |

**→ 如实标注：在 W1 完成前，`external-sandbox` 的 `network_access` 字段
无实际效果。它目前等价于 `danger-full-access` 但保留了网络意图。**

**→ 这个事实已写进 `responsibility_notice` 的用户提示里（不是藏在代码注释里）。**

---

## 十二、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| **真实 WFP 网络限制** | ⚠️ 未实现（W1）→ `network_access` 无实际效果 |
| **容器检测的可靠性** | ⚠️ Windows 无可靠方式 —— 已标注为「仅提示，非判据」 |
| TS 侧的类型定义 | 本项只做了 Rust 侧；TS 侧 `SandboxMode` 需要同步 |
| 与 ACL 流程的接线 | `skips_file_confinement()` 已提供，但调用方未接线（属 A8/S 层） |

### 12.1 ★ 一个必须同步的后续项

**TS 侧 `SandboxMode` 需要加 `'external-sandbox'`**：
```ts
export type SandboxMode =
  | 'read-only'
  | 'workspace-write'
  | 'danger-full-access'
  | 'external-sandbox';       // ★ 需要加
```

**→ 本项只实现了 Rust 侧。TS 侧的同步留给后续（或 Y3 一起做）。**
