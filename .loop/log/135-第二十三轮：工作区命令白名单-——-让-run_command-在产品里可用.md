# 第 135 轮 · 第二十三轮：工作区命令白名单 —— 让 `run_command` 在产品里可用

## 43. 第二十三轮：工作区命令白名单 —— 让 `run_command` 在产品里可用

> 产出：`workspace.ts` 加工作区级命令规则 + 13 条测试 + 破坏验证 6 条

### 43.1 修的是第 42.6 节记的问题

```text
worker-factory 造的闸门里 allowCommands: false
→ run_command 在生产路径上完全被拒
```

**那是安全的默认**（§5.5），但意味着「沙箱能跑 npm」在产品里没打开。

### 43.2 设计：为什么放在工作区而不是 agent 配置

**§5.5 的 `allowCommandRules` 属于 `WorkspacePolicy`** ——
命令白名单是**拥有者**定的边界（「这个仓库允许跑什么」），
不是使用者偏好。

**agent 只能收紧，不能放宽**（§5.3）。

### 43.3 三个字段

```ts
interface WorkspaceEntry {
  allowCommands?: boolean;          // 总开关。缺省 = false
  allowCommandRules?: CommandRule[]; // 参数级白名单
}
```

**为什么两个字段而不是一个**：
- `allowCommands` 表达「整体关闭执行能力」（生产部署可能要）
- `allowCommandRules` 表达「允许跑什么」
- **分开才能区分「明确关闭」与「没配」**

### 43.4 ★★ 加载时就校验规则（两道防线）

**写入时**（`addWorkspace`）+ **加载时**（`parseRegistry`）都校验。

**为什么加载时也要校验**：用户可能**手改注册表** ——
加载时的校验是**最后一道防线**。

**为什么不能跳过非法规则**（而不是抛错）：
跳过会让「我以为配了 5 条」变成「实际 3 条生效」，而且**没有提示**。
**配置错误必须在写入时暴露。**

**破坏 ①② 分别打这两道防线，各抓到 1–2 条。**

### 43.5 ★★★ 实测：两种拒绝路径的区别

```text
[①] 没配（allowCommands=undefined）     → denied: 这个工作区不允许执行命令
[②] allowCommands=true + 没配规则         → denied: 工作区没有配置命令白名单（空 = 全部拒绝）
[③] allowCommands=true + 规则命中 npm test → allow
[④] 规则命中但命令是 npm install          → deny: 命令不在白名单里
[⑤] rm -rf /                              → deny
```

**第一条测试我一开始断言错了**：我期望「白名单」文案，实际是
「不允许执行命令」—— 因为 `undefined` 按 `=== true` 判成 `false`，
先命中 `allowCommands === false` 那条。

**这不是 bug，是更清楚的错误信息**（缺省配置时直接说「不允许执行」）。
**已改成两条测试分别覆盖这两种路径。**

### 43.6 ★★ 一个必须说明的取舍：空白名单 = 全拒

```text
allowCommands: true + allowCommandRules: []
  → deny（"什么都没列" = 全拒）
```

**若空表示「全允许」，「忘配」就变成裸奔。**

**这是 §5.5 的核心默认，测试 `allowCommands=true 但规则为空 → 全拒` 钉住。**

### 43.7 ★ `allowCommands` 是总开关

```text
allowCommands: false + 规则非空 → 仍全拒
```

**因为总开关优先**。配了规则但关闭执行能力 → 以关闭为准。

### 43.8 配好之后怎么用

```json
{
  "name": "jl",
  "path": "C:\\Users\\...\\jl",
  "allowCommands": true,
  "allowCommandRules": [
    { "command": "npm", "args": ["test"] },
    { "command": "git", "args": ["status"] },
    { "command": "git", "args": ["diff", "*"] },
    { "command": "git", "args": ["log", "*"], "maxMode": "read-only" }
  ]
}
```

**写完用 `jlc workspace add` 或手改 `~/.jlc/workspaces.json`。**

### 43.9 破坏验证：6 条全抓到

| # | 破坏 | 抓到 |
|---|---|---|
| ① | 加载时不校验规则 | 1 条 |
| ② | 写入时不校验规则 | 2 条 |
| ③ | 不持久化 `allowCommands` | 1 条 |
| ④ | 不持久化 `allowCommandRules` | **4 条** |
| ⑤ | 加载时不解析 `allowCommands` | 1 条 |
| ⑥ | 加载时不解析 `allowCommandRules` | **3 条** |

**④⑥ 各抓到 3–4 条** —— 持久化往返被充分覆盖。

### 43.10 验证

```text
workspace-command-rules 测试   13/13
全量测试                       1,600 tests / 1,599 pass / 0 fail
破坏验证                       6/6 抓到且还原干净
六脚本                         全绿
```

### 43.11 仍未完成

| 缺口 | 状态 |
|---|---|
| `run_command` 在产品里可用 | **✅ 已完成（需工作区显式配规则）** |
| 网络策略（WFP） | **未做** —— §8.2 设计有，代码无 |
| 配额（进程数/内存/CPU） | **未做** —— §8.1.5 |
| macOS / Linux 后端 | **仅设计**（§17 第 28/29 步标「设计，不测」） |
| 提权账户路径 | **未做** |
| 隐藏账户 + 生命周期 | **未做** |
| 诊断 + 自修复（§9.4） | **未做** |
| 性能四门槛实测（§15.4） | **部分**（P1/P2 测过，P3 已删，P4 未单测） |
---

---

> 本文件由第 154 轮的补齐脚本从设计文档抽取生成 ——
> 这些轮次的原始记录在 `docs/permission-sandbox-design.md`，
> 这里同步为 `.loop/log` 的逐轮日志（目标要求该目录是产物之一）。
