# 阶段二第 3 步：A34 / A35 SQ/EQ 协议 + Begin/End 配对

**日期**：2026-12-16
**轮次**：15（阶段二第 3 步）
**采纳点**：A34（SQ/EQ 双向协议）+ A35（Begin/End 配对事件）+ 补第 1 步的 ④ start 段
**依据**：`docs/replication/09-api-protocol.md`

---

## 一、做了什么

### 1. `local/src/protocol.ts`（新建 ~330 行）

**SQ/EQ 双向协议**：

```text
Op（客户端 → Agent）      8 个变体
EventMsg（Agent → 客户端） 9 个变体
```

**为什么只做 8 + 9，不做 codex 的 28 + 84**：
- Op 的 28 个里 6 个实时语音、4 个动态工具、MCP 刷新、配置重载 → 依赖未做的子系统
- EventMsg 的 84 个里大量属外围簇
- 先做**与我方动作闭集对应**的部分，再逐族补

### 2. `PairTracker` + `ProtocolEmitter`

**Begin/End 配对是协议层约束，不是靠实现自觉。**

三类违规都要留痕（判据 6）：

| 违规 | 含义 |
|---|---|
| `orphan-end` | 有 `ToolEnd` 没 `ToolBegin` |
| `orphan-delta` | 有 `ToolDelta` 没 `ToolBegin` |
| `unpaire-begin` | 收尾时 `ToolBegin` 仍未关闭 |

**`drainUnpaired()` 必须显式调用** —— 否则漏报的 Begin 会跨 turn 累积，永远查不出来。

### 3. 补第 1 步漏的 ④ `start` 段

第 1 步把 start 并入了 finish 的配对语义，**trace 里没有独立的 start**。
本轮补上，并在 `start` 时同时发 `ToolBegin`。

---

## 二、实测数据

| 指标 | 值 |
|---|---|
| 新增测试 | **26 个** |
| 测试总数 | 1919 → **1945** |
| 通过 | **1944** |
| 失败 | **0** |
| 破坏验证 | **14 条全部抓到，0 漏，0 编译错** |
| 无害改动 | 2 条，**0 误报** |
| 产物检查 | **27 项全过** |

---

## 三、★ 破坏验证抓到两个真实缺陷

### 缺陷 1：参数校验失败时发出孤儿 `ToolEnd`（协议违规）

**最初的 `fail()` 无条件发 `ToolEnd`。**

参数非法、工具不存在、hook 拒绝这些失败都发生在**真正开始执行之前** ——
那时并没有发过 `ToolBegin`，于是产生 **orphan-end 违规**（外部观察者会收到
一个不属于任何调用的「结束」）。

**这是协议层的实质错误，不是文案问题。**

**修正**：加 `began` 标记。

```typescript
let began = false;   // 是否宣告过「开始」
// start 段：
pipeline.protocol?.emit({ kind: 'ToolBegin', ... });
began = true;
// 失败路径：
if (began) {
  pipeline.protocol?.emit({ kind: 'ToolEnd', ok: false, code });
}
```

**语义**：**没宣告开始，就不能宣告结束。**

### 缺陷 2：trace 顺序断言过时（6 段 → 7 段）

补 `start` 后 trace 顺序变了。测试断言旧的 6 段，报 1 个失败。

**这是改进，不是回归** —— 更新断言为 7 段。

---

## 四、★ 产物检查暴露的引用不规范问题

产物检查报 3 项失败：

```text
FAIL 22. 引用 codex Op 28 变体
FAIL 23. 引用 codex EventMsg 84 变体
FAIL 26. 测试覆盖关键分支（缺: began）
```

**前两项的原因**：我在 `protocol.ts` 里写了简写引用 `protocol.rs:698`，
而不是规格要求的完整格式 `codex:codex-rs/protocol/src/protocol.rs:698`。

**按 LOOP.md ③ 的要求**，每个采纳点必须是**完整可核验**的格式 ——
简写在文档核验器（`verify-replication.cjs`）里也会匹配不到。

**已全部改成完整格式**（4 处）。

**第三项**：测试没覆盖 `began` 这个新分支。已补测试
「★ began 语义：开始后失败必须发 End，没开始就不能发 End」。

---

## 五、留下什么

| 文件 | 变化 |
|---|---|
| `local/src/protocol.ts` | **新建**（约 330 行） |
| `local/src/tool-pipeline.ts` | 加 `protocol` 选项（可选） |
| `local/src/tools.ts` | ④ start 段、`began` 标记、Begin/End 发射 |
| `local/test/protocol.test.ts` | **新建**（26 个测试） |
| `.loop/fusion/break-protocol.cjs` | **新建**（14 条破坏 + 2 条无害） |
| `.loop/fusion/verify-protocol-artifacts.cjs` | **新建**（27 项检查） |

### 未做（记录）

| 项 | 为什么 | 何时 |
|---|---|---|
| `ToolDelta` 实际发射 | 需要流式工具输出（我方工具目前一次性返回） | 有流式工具时 |
| `TurnStarted` / `TurnComplete` 发射 | 需要改 `worker` / `turn` 路径 | 第 5 步（AgentStatus） |
| `ContextCompacted` 发射 | `compaction.ts` 无调用方（I36） | 同 I36 |
| `ApprovalResponse` / `UserInputAnswer` 接线 | 需要审批回路打通 | 后续 |
| 其余 Op/EventMsg 变体 | 依赖未做子系统 | 逐族补 |

---

## 六、验证命令

```powershell
npm run local:test                                     # 1944 pass / 0 fail
node .loop/fusion/break-protocol.cjs                   # BREAK-TEST OK（14/14）
node .loop/fusion/verify-protocol-artifacts.cjs        # ARTIFACT-CHECK OK（27/27）
```
