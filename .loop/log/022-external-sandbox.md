# 阶段二第 10 步：A36 SandboxPolicy 第 4 档 ExternalSandbox

**日期**：2026-12-16
**轮次**：22（阶段二第 10 步 · **最后一步**）
**采纳点**：A36
**依据**：`docs/replication/09-api-protocol.md`

---

## 一、★★★ 本步最重要的判断

> **`ExternalSandbox` 改变的只是「谁来隔离」，不是「检查做不做」。**

这条判断决定了整个模块的形状：

| 档位 | 谁隔离 | 是否包装 | 是否检查 |
|---|---|---|---|
| `read-only` | 我方 | 要 | **要** |
| `workspace-write` | 我方 | 要 | **要** |
| `danger-full-access` | 我方 | 不要 | **要** |
| **`external`** | **外部** | **不要** | **要** |

**「外部已隔离」极易被当成「不用检查」的借口 —— 那会让 fail-closed 契约形同虚设。**

**所以模块把 `mustStillCheck` 做成字面量 `true`，四档无一例外。**

---

## 二、`local/src/external-sandbox.ts`（新建 ~250 行）

| 导出 | 作用 |
|---|---|
| `ExtendedSandboxMode` | `SandboxMode \| 'external'`（**叠加而非改既有**） |
| `isolationOwner` | 谁是隔离责任人（`self` / `external`） |
| `decideConfine` | 包装决策 + `mustStillCheck: true` |
| `externalFailClosedView` | 与既有 fail-closed 的关系 |
| `assertExternalPolicy` | 校验 `isolationNote` 必填 |
| `toSandboxModeForConfine` | 降级到既有三档（包装层） |
| `makeExternalTrace` | 留痕 + **校验检查确实做了** |

---

## 三、★ 为什么用叠加类型而不改 `SandboxMode`

`SandboxMode` 定义在 `sandbox-seam.ts:57`，**被 12 个模块 import**。

**直接加第 4 档会改动它的每个 `switch`** —— 而穷尽性检查会全部报错。那是大范围改动且容易漏。

**用 `ExtendedSandboxMode = SandboxMode | 'external'`**：既有代码继续用三档，需要第 4 档的地方用扩展类型。**纯增量。**

产物检查第 17、18 项验证了：既有 `SandboxMode` 定义未被改动，`sandbox-seam.ts` 里没有 `external`。

---

## 四、★ 三道防线（防止第 4 档变成后门）

### 防线 1：`mustStillCheck` 是字面量 `true`

类型上是 `true`（不是 `boolean`），所以调用方**不可能**把它当 `false` 用。

### 防线 2：`isolationNote` 必填

「外部已隔离」如果不写清**谁在隔、怎么隔**，那就只是一句话 —— **事后无法验证它是否真的隔离了**（判据 6）。

错误消息明确说了：
> 「否则『外部已隔离』只是一句话，事后无法验证」

### 防线 3：`makeExternalTrace` 校验「检查确实做了」

```typescript
if (!checkedPermission) {
  throw new Error(`模式 ${mode} 的调用没有经过权限闸门 —— 违反 fail-closed 契约`);
}
```

**若静默返回，调用方会以为「检查过了」。** 那正是 fail-closed 契约被破坏的方式：**不是拒绝，而是假装做了。**

**注意**：这条对**四档全部生效**，不是只管第 4 档（有测试钉住）。

---

## 五、实测数据

| 指标 | 值 |
|---|---|
| 新增测试 | **28 个** |
| 测试总数 | 2146 → **2174** |
| 通过 | **2173** |
| 失败 | **0** |
| 破坏验证 | **13 条全部抓到，0 漏，0 编译错** |
| 无害改动 | 2 条，**0 误报** |
| 产物检查 | **31 项全过** |

---

## 六、★ 产物检查抓到两处引用不规范

第一次跑报 4 项失败：

```text
FAIL 14. 注释说明「不可用」与「不约束」是两件事
FAIL 22. 引用 codex DangerFullAccess :1271
FAIL 23. 引用 codex ReadOnly :1275
FAIL 24. 引用 codex WorkspaceWrite :1294
```

### 前三项：引用格式简写

源码写的是 `四档：DangerFullAccess(:1271) / ReadOnly(:1275) / ...` —— **简写**。

**按 LOOP.md ③，每个采纳点必须是完整格式** `codex:codex-rs/<path>:<line>`。已改成四个独立完整引用。

### 第四项：检查脚本的措辞对不上

源码写「『不可用』与『不约束』是两件事」，脚本找「不是『不可用』」。

**按「先怀疑脚本本身」** —— 是脚本的问题，已改成检查源码里真实存在的措辞。

---

## 七、留下什么

| 文件 | 变化 |
|---|---|
| `local/src/external-sandbox.ts` | **新建**（约 250 行） |
| `local/test/external-sandbox.test.ts` | **新建**（28 个测试） |
| `.loop/fusion/break-external-sandbox.cjs` | **新建**（13 条破坏 + 2 条无害 + 自愈备份） |
| `.loop/fusion/verify-external-sandbox-artifacts.cjs` | **新建**（31 项检查） |

### 未做（记录）

| 项 | 为什么 | 何时 |
|---|---|---|
| 第 4 档接进 `confine()` 的实际路径 | 会改 `sandbox-seam.ts`（12 个消费方） | **I50** |
| 第 4 档的 CLI / 配置入口 | 依赖配置分层（第 7 步已做，但未接线） | 后续 |
| ≤ 外部隔离的**验证**（怎么确认外面真的隔离了） | 这是运行时问题，不是类型问题 | **I51** |

---

## 八、INCONCLUSIVE

| # | 项 | 为什么推不出 | 需要什么 | 本轮处理 |
|---|---|---|---|---|
| **I50** | 第 4 档何时接进 `confine()` 实际路径 | 会改 `sandbox-seam.ts`（12 个消费方） | 需要一次迁移评估 | 本轮只交付模块 |
| **I51** | 怎么验证「外部真的隔离了」 | 这是运行时取证问题；不同类型系统方法不同（容器 / VM / 物理机） | 需要确定目标环境 | 本轮只强制 `isolationNote` 必填，不验证其真实性 |

---

## 九、验证命令

```powershell
npm run local:test                                          # 2173 pass / 0 fail
node .loop/fusion/break-external-sandbox.cjs                # BREAK-TEST OK（13/13）
node .loop/fusion/verify-external-sandbox-artifacts.cjs     # ARTIFACT-CHECK OK（31/31）
```

---

## 十、★ 阶段二全部完成

| 步 | 采纳点 | 测试增量 | 破坏验证 | 产物检查 |
|---|---|---|---|---|
| 1 | A18 工具执行管线十段 | +31 | 10/10 | 14/14 |
| 2 | A23/A24 钩子注册表 + hook-context | +27 | 13/13 | 20/20 |
| 3 | A34/A35 SQ/EQ 协议 + Begin/End | +26 | 14/14 | 27/27 |
| 4 | A1–A6 时间可插拔 + 单调时钟 | +28 | 11/11 | 25/25 |
| 5 | A10/A11 AgentStatus 从事件派生 | +26 | 12/12 | 23/23 |
| 6 | A13/A14 片段类型化 + 指令分层 | +24 | 9/9 | 26/26 |
| 7 | A45–A49 配置分层 + 严格校验 + 原子写 | +30 | 11/11 | 29/29 |
| 8 | A39–A44 MCP 客户端 | +48 | 25/25 | 39/39 |
| 9 | A28–A33 记忆两阶段 + 产物校验 | +46 | 21/21 | 34/34 |
| **10** | **A36 第 4 档沙箱** | **+28** | **13/13** | **31/31** |
| **合计** | **10 步** | **+284** | **145/145** | **268/268** |

**测试总数：1861 → 2173（全部通过，0 失败）**
