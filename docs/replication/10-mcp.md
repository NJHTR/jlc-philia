# 10 · MCP：三层分离的协议客户端（第 11 轮）

**日期**：2026-12-15
**阶段**：阶段一 · 设计 loop · 第 11 轮
**子系统**：`mcp`
**性质**：逐函数对齐
**本轮核心结论**：**MCP 在 codex 里是「三层分离的协议客户端」：传输（`rmcp-client`）/ 连接集（`connection_manager`）/ 运行时（`runtime`）。我方零覆盖，且是曾主动选择不做。**

---

## 一、本轮要回答的四个问题

| # | 问题 | 答案 |
|---|---|---|
| 1 | `codex-mcp` 与 `rmcp-client` 的关系？ | 见 §2.1。**上层编排 vs 底层传输** |
| 2 | MCP 工具如何进入工具注册表（与 A18 管线衔接）？ | 见 §3.2。**`McpBinding` 不可变目录 + `prepare_call`** |
| 3 | dsh 的 15,281 行与 codex 的 82,688 行差在哪？ | 见 §4。**INCONCLUSIVE（I29）** |
| 4 | 我方是否真的完全零覆盖？ | 见 §5。**是，且是 `tools.ts:34` 主动选择不做** |

---

## 二、真实规模与分层

### 2.1 两个 crate 的分工

| crate | 文件 | 总行数 | 非测试 |
|---|---|---|---|
| **`codex-mcp`** | 70 | **34,775** | 48 / **18,635** |
| **`rmcp-client`** | 101 | **37,903** | 67 / **24,414** |
| **合计** | **171** | **72,678** | — |

**分工（从 `runtime.rs:1` 的注释确认）：**

参考：`codex:codex-rs/codex-mcp/src/runtime.rs:1`

原文：

> `//! Runtime support for Model Context Protocol (MCP) servers.`
> `//! Transport startup lives in [crate::rmcp_client] and connection-set behavior lives in [crate::connection_manager].`

**★★★ 三层分离，注释里明确写了：**

```text
transport startup      → rmcp_client.rs（2,029 行）
connection-set behavior → connection_manager.rs（1,687 行）
runtime（thread-owned） → runtime.rs（1,814 行）
```

### 2.2 `codex-mcp` 的完整模块清单（48 非测试文件）

| 分层 | 文件 |
|---|---|
| **入口/导出** | `lib.rs` 158 / `mcp/mod.rs` 960 |
| **运行时** | `runtime.rs` 1,814 / `runtime/status.rs` 161 |
| **连接** | `connection_manager.rs` 1,687 / `connection_pool.rs` 596 / `connection_manager/{resources,startup,required,status,network_policy,catalog_telemetry,tool_catalog}.rs` |
| **目录** | `catalog.rs` 939 / `tool_catalog_cache.rs` 493 / `client_tool_catalog.rs` 374 |
| **绑定** | `binding.rs` 571 / `binding_clients.rs` 187 |
| **征询** | `elicitation.rs` 737 / `user_verification_elicitation.rs` 34 / `auth_elicitation.rs` 436 |
| **认证** | `mcp/auth.rs` 579 / `auth.rs` 205 / `auth_changes.rs` 63 / `ema_auth.rs` 279 / `ema_account.rs` 116 / `ema_token_source.rs` 430 |
| **可信访问** | `trusted_access.rs` 329 |
| **资源** | `resource_client.rs` 432 / `resource_origin.rs` 320 |
| **服务端** | `server.rs` 584 / `server_key.rs` 56 |
| **工具** | `tools.rs` 358 / `tool_request_meta.rs` 71 |
| **插件/应用** | `plugin_config.rs` 341 / `agent_plugin_config.rs` 533 / `codex_apps.rs` 71 / `codex_apps/file_params.rs` 220 |
| **沙箱** | `sandbox_executable.rs` 51 / `sandbox_metadata.rs` 113 |
| **其他** | `client_capabilities.rs` 93 / `event_stream.rs` 161 / `pagination.rs` 85 / `openai_docs_source_attribution.rs` 57 |

---

## 三、逐函数对齐

### 3.1 ★ `catalog.rs`：解析，但不改身份

参考：`codex:codex-rs/codex-mcp/src/catalog.rs:1`

原文：

> `//! Resolve server declarations without changing their identities. The exposure mode`
> `//! selects which servers are available and how they are presented to the model.`

**★★★ 一句话两条约束：**
1. **解析声明，但不改身份**（`without changing their identities`）
2. **暴露模式决定「哪些可用」与「如何呈现」**

**第 2 条对应判据 5**：暴露模式是「形状约束」（哪些可见），不是「结论约束」（该不该用）。

### 3.2 ★★ `binding.rs`：不可变目录 + 执行句柄

参考：`codex:codex-rs/codex-mcp/src/binding.rs:1`

原文：`//! Immutable MCP catalog and execution handles.`

参考：`codex:codex-rs/codex-mcp/src/binding.rs:38`（`McpBinding`）

**关键方法（从源码读出）：**

```rust
pub fn empty(config: Arc<McpConfig>) -> Self                      // :49
pub fn config(&self) -> &Arc<McpConfig>                           // :78
pub fn plugins_available(&self) -> bool                           // :82
pub fn tools(&self) -> &[ToolInfo]                                // :87
pub fn tool_info(&self, server, tool) -> Option<&ToolInfo>        // :92
pub fn prepare_call(&self, server, tool) -> Option<PreparedMcpCall>  // :99  ★
pub fn has_servers(&self) -> bool                                 // :106
pub fn server_environment_id(&self, server) -> Option<&str>       // :111
```

参考：`codex:codex-rs/codex-mcp/src/binding.rs:189`（`PreparedMcpCall`）
参考：`codex:codex-rs/codex-mcp/src/binding.rs:213`（`profile()` 返回 `PermissionProfile`）

**★★★ 这是 MCP 工具接入工具管线的关键：**

```text
McpBinding（不可变快照）
  → tools() 给出工具清单
  → prepare_call() 返回 PreparedMcpCall
  → PreparedMcpCall::profile() 给出权限档案
  → 权限档案进入工具执行管线（A18 的第②③段）
```

**「准备调用」与「执行调用」是分开的** —— 这正好对应第 7 轮 A20「执行三层分离」。

**判定：缺**（我方无 MCP，故也无此结构）。

### 3.3 ★ `trusted_access.rs`（329 行）：可信访问校验

参考：`codex:codex-rs/codex-mcp/src/trusted_access.rs:1`

import 列表：`HttpClient` / `HttpHeader` / `HttpRedirectPolicy` / `HttpRequestParams` / `McpServerMetadata` / `McpServerOrigin`。

**它在校验「这个 MCP 服务器是否可信」**，且**走受控的 HTTP 客户端**（不是裸请求）。

**判定：缺**。

### 3.4 ★★ `elicitation.rs`（737 行）：征询

参考：`codex:codex-rs/codex-mcp/src/elicitation.rs:1`

**MCP 的 `elicitation`** 是协议里的「服务端向用户征询信息」。

第 10 轮发现 `Op::ResolveElicitation`（`:844`）—— **这是一个 Op**，说明征询走主协议。

**判定：缺**。

### 3.5 `rmcp-client`：底层传输

| 文件 | 行数 | 职责 |
|---|---|---|
| `rmcp_client.rs` | 2,400 | 客户端主体 |
| `oauth.rs` | 2,061 | ★ OAuth 授权 |
| `perform_oauth_login.rs` | 1,608 | OAuth 登录流程 |
| `http_client_adapter.rs` | 1,411 | HTTP 适配 |
| `stdio_server_launcher.rs` | 1,206 | ★ stdio 启动 |
| `auth_status.rs` | 927 | 认证状态 |
| `elicitation_client_service.rs` | 721 | 征询客户端 |
| `executor_process_transport.rs` | 528 | 执行器进程传输 |
| `resolved_store.rs` | 509 | 凭证存储 |
| `oauth_http_client.rs` | 498 | OAuth HTTP |

**★★ 两种传输：HTTP（`http_client_adapter`）+ stdio（`stdio_server_launcher`）。**

**★★ OAuth 相关共 4,000+ 行** —— 认证是 MCP 的一大块。

---

## 四、三方对照

| 项目 | codex | easyCode | dsh |
|---|---|---|---|
| MCP crate | `codex-mcp` 70 / 34,775 | `easycode-mcp` 55 / 26,908 | `packages/mcp` 66 / 15,281 |
| 底层客户端 | `rmcp-client` 101 / 37,903 | 未测 | — |
| **合计** | **72,678** | **26,908** | **15,281** |

**〔★★★★ 关键观察〕三家规模差很大：**

```text
codex    72,678 行（含独立 rmcp-client）
easyCode 26,908 行（无独立 rmcp-client，或已合并）
dsh      15,281 行
```

**easyCode 的 MCP 比 codex 少 45,770 行** —— **这是第四次证明 easyCode 不是超集**（约束 A）。

**具体少在哪：**

| 文件 | codex | easyCode |
|---|---|---|
| `rmcp_client.rs` | 2,029 | 1,557 |
| `connection_manager.rs` | 1,687 | 1,158 |
| `runtime.rs` | 1,814 | 1,378 |
| `catalog.rs` | 939 | 708 |
| `auth.rs`（mcp 下） | 579 | 498 |

**而且 easyCode 没有独立的 `rmcp-client` crate** —— 它把传输合并进了 `easycode-mcp`。

**〔判定〕这是 easyCode 的架构简化，不是能力缺失。** 但需在阶段二确认。

**INCONCLUSIVE（I29）**：
- 为什么推不出：easyCode 是否真的少了能力，还是只是合并了 crate
- 需要什么才能推出：读 easyCode 的 `rmcp_client.rs` 1,557 行与 codex 的 2,029 行差异
- 本轮处理：标 INCONCLUSIVE

---

## 五、我方覆盖：零，且是主动选择

实测扫描 273 个文件（`local/src` + `local/test` + `sandbox/src`）：

| 特征 | 命中 |
|---|---|
| `MCP` 字面 | 2 处（1 处是 ACL 的 `memcpy` 误命中） |
| `json-rpc` | **0** |
| `initialize` 握手 | **0** |
| `tools/list` | **0** |
| `tools/call` | **0** |
| stdio transport | **0** |
| `text/event-stream` | 2 处（我方模型流 + SSE 推流，与 MCP 无关） |

### 5.1 ★ 唯一一处真正的 MCP 提及是「主动不做」

参考：`self:local/src/tools.ts:34`

原文：

```text
*   · MCP / dynamic tool / plugin install——用不上
```

**这不是遗漏，是曾经做过的判断。**

**〔必须诚实〕这个判断在「做 Agent 运行时」的语境下是站不住的**：
- 三家都有 MCP
- MCP 是「能力可插拔」最成熟的标准
- 判据 9「能力不枚举，资源才枚举」正是 MCP 的思路

**所以本条要从「用不上」改为「必须做」。**

---

## 六、采纳点（本轮定稿）

| # | 采纳什么 | 参考出处 | 判据 | 理由 |
|---|---|---|---|---|
| **A39** | ★ **MCP 三层分离**：传输 / 连接集 / 运行时 | `codex:codex-rs/codex-mcp/src/runtime.rs:1` | 一切皆插拔 | 换传输不改运行时 |
| **A40** | ★ **`McpBinding` 不可变目录 + `prepare_call` 分两段** | `codex:codex-rs/codex-mcp/src/binding.rs:38` | A20 呼应 | 准备与执行分离，权限档案在「准备」时确定 |
| **A41** | ★ **`catalog` 解析但不改身份 + 暴露模式控可见性** | `codex:codex-rs/codex-mcp/src/catalog.rs:1` | 5（形状） | 与判据 5 一致 |
| **A42** | **`trusted_access` 可信访问校验（走受控 HTTP 客户端）** | `codex:codex-rs/codex-mcp/src/trusted_access.rs:1` | 5 + fail-closed | 不可信 MCP 服务器必须拦住 |
| **A43** | **`elicitation` 征询走主协议（`Op::ResolveElicitation`）** | `codex:codex-rs/protocol/src/protocol.rs:844` | 1（同构） | 征询是人与 Agent 之间的交互，走同一协议 |
| **A44** | **两种传输：HTTP + stdio** | `codex:codex-rs/rmcp-client/src/stdio_server_launcher.rs:1` | 一切皆插拔 | 传输是插件 |

---

## 七、不采纳及理由

| 不采纳 | 理由 |
|---|---|
| OAuth 全套（4,000+ 行） | 我方本地优先，无 OAuth 服务器；`auth.ts` 的 API key 模式够用 |
| `ema_*`（4 个文件 / 941 行） | 企业托管账号，属云服务端 |
| `codex_apps` / `plugin_config` | 依赖插件系统（第 13 轮） |
| `pagination.rs` 85 行 | MCP 分页；先用全量 |

---

## 八、本轮 INCONCLUSIVE

| # | 项 | 为什么推不出 | 需要什么 | 本轮处理 |
|---|---|---|---|---|
| **I29** | easyCode 是否真的少了 MCP 能力 | 少 45,770 行，但可能是 crate 合并 | 读 easyCode `rmcp_client.rs` 1,557 行与 codex 2,029 行的差异 | 标 INCONCLUSIVE |
| **I30** | dsh `packages/mcp` 15,281 行是否等价 | 规模只有 codex 的 21% | 读 dsh mcp 的模块清单与主流程 | 标 INCONCLUSIVE |
| **I31** | 我方是否该先做 MCP 客户端还是服务端 | 两者都需 | 判断：我方作为「被调用方」还是「调用方」优先 | 阶段二定 |

---

## 九、阶段二实现计划（本子系统）

| 步 | 做什么 | 破坏验证 |
|---|---|---|
| **1** | 改 `tools.ts:34` 的注释：从「用不上」改为「必须做」 | — |
| **2** | 建 `mcp/transport.ts`（HTTP + stdio 两种） | 破坏「只有一种传输」→ 测试断言另一种不可用 |
| **3** | 建 `mcp/binding.ts`：不可变目录 + `prepareCall` | 破坏「准备与执行合并」→ 测试断言权限档案在准备时缺失 |
| **4** | 建 `mcp/catalog.ts`：解析不改身份 + 暴露模式 | 破坏「改身份」→ 测试断言服务器 id 被重写 |
| **5** | 建 `mcp/trusted.ts`：可信访问校验 | 破坏「不校验」→ 测试断言不可信服务器被放行 |
| **6** | `Op` 加 `ResolveElicitation`（与 A34 合并） | 破坏「不响应征询」→ 测试断言征询超时 |

**不含**：OAuth、`ema_*`、`codex_apps`、分页。

---

## 十、下一轮（第 12 轮）预告

**阶段一还剩：`K2 配置与环境`（38,601 行）—— 最后一个内簇。**

按 LOOP.md 的计划，K2 **本来就应该最后做**（配置依赖全部功能）。

**K2 的真实结构（第 2 轮测）：**
- `config` 是目录（39 文件 / 38,601 行）
- 含 `edit/` 子目录 + `auth_keyring.rs` + 多个 `*_tests.rs`

**第 12 轮做 K2，然后阶段一收尾。**

---

## 十一、本轮核验

`node .loop/fusion/verify-replication.cjs 10` 必须全绿。
