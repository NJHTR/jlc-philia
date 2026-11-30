# 第 139 轮 · 第二段第 31 步：WFP 实测需要管理员 —— 未提权**不做网络隔离**

> §17 第 31 步 / §8.2 + §8.2.1（设计修正）。
> **这一轮补上了 §18 最后一项不确定。**

## ① 产出

| 文件 | 内容 |
|---|---|
| `sandbox/src/bin/probe_wfp_filter.rs` | **新探针**，真的调 WFP 写入 API |
| `sandbox/Cargo.toml` | +`probe_wfp_filter` bin |
| `local/src/network-policy.ts` | **约 220 行** |
| `local/test/network-policy.test.ts` | **18 条测试** |
| `.loop/destroy-np.cjs` | 破坏验证（8 条） |
| `local/src/sandbox-seam.ts` | `ConfinedCommand` 加 `network` |
| `local/src/sandbox-exec.ts` | hint 拼网络提示 |
| `local/src/sandbox-provider.ts` | 带 `network` |
| `docs/permission-sandbox-design.md` | **v1.26**：§8.2.1 + §44 |
| `.loop/verify-probe.cjs` | +8 条断言（81 条） |

## ② ★★★ 实测：WFP 确实需要管理员

**未提权，Windows 11：**

```text
[1] 提权状态：未提权（普通用户）
[2] FwpmEngineOpen0   → 0    (ERROR_SUCCESS)       engine 能打开
[3] FwpmSubLayerAdd0  → 5    (ERROR_ACCESS_DENIED) ★
[4] FwpmFilterAdd0    → 5    (ERROR_ACCESS_DENIED) ★
```

**设计 §8.2 的推测（"命名暗示需要管理员，未核实"）→ 实测证实。**

## ③ ★ 旧探针的一个问题

`probe_acl_wfp.rs` 的**注释**里提到 `FwpmFilterAdd0`，但**代码从未调用** ——
那条"未核实"悬了很久。

**新探针真的调了。** 并且 `verify-probe.cjs` 加了一条断言防止同类问题：
「探针不含"只提到不调用"的痕迹」。

**〔这条断言我做了判别力自检〕**：用"只在注释提到"的样本测它 →
返回 `false`（能抓到）→ 断言有效。

> 本会话已多次踩"断言恒真"，这次主动验证了判别力。

## ④ ★★ 这推翻了什么

**v1.3 假设**：WFP 可在沙箱进程里装规则，persistent 模式保证退出后仍生效。
**实测**：未提权下这条路走不通。

**且 Windows 上没有免管理的替代：**

| 手段 | 免管理？ |
|---|---|
| WFP | **否**（实测） |
| `netsh advfirewall` | 否 |
| 受限令牌 | **不影响网络** |
| 私有桌面 | **不影响网络** |

## ⑤ ★★ 诚实的设计结论

> **本设计在未提权模式下只做「文件系统隔离」，不做「网络隔离」。**

网络策略的表达存在（`NetworkPolicy`），但**执行能力缺失**，
`enforcement` 如实标 `partial`。

## ⑥ ★★ fail-closed 的两种错误选择

```text
① 拒绝运行联网命令 —— 但我们无法判断一条命令是否会联网
② 拒绝运行任何命令 —— 太粗暴
```

**② 尤其错**：§6.1 默认 `read-only`，而只读命令仍可能联网
（`git fetch` / `npm install`）。若"不能强制网络 → 拒绝一切"，**沙箱就完全不能用**。

**正确做法是 ③：如实标注 `unenforced`，让上层决定怎么呈现。**

**但也不能静默放行** —— 那等于把"没做到"说成"做到了"。

## ⑦ ★★ 强制能力三值而不是布尔

```ts
type NetworkEnforcement = 'yes' | 'no' | 'unknown';
```

| 值 | 含义 |
|---|---|
| `'no'` | 实测过，确实不能 |
| `'unknown'` | **没测过** |

**把"没测"说成"不能"和说成"能"一样有害。**

- Windows 未提权 → `'no'`（实测）
- Windows 提权 → `'unknown'`（**推断，不是实测**）
- macOS/Linux → `'unknown'`（只有设计）

**破坏 ①②（未提权/提权都说 `'yes'`）各抓到 5 条。**

## ⑧ ★★★ 提示文本进 hint

```text
[sandbox: 网络策略 deny **未被强制**]
[sandbox: 当前后端在未提权模式下无法安装 WFP 过滤器（实测 ERROR_ACCESS_DENIED）]
[sandbox: 命令仍可自由联网 —— 不要假设网络被隔离]
```

**若模型以为网络被隔离**，会把「连接失败」归因于沙箱 —— 而实际可能是别的错。
**反过来也危险**：它可能以为自己不能联网，而实际能。

## ⑨ ★ 礼貌性缓解：代理黑洞

```ts
withProxyBlackhole(env)  // HTTP_PROXY=http://127.0.0.1:1, NO_PROXY=''
```

**〔这是"礼貌性"的，不是强制的〕**
任何程序都可以忽略 `HTTP_PROXY`。**不能说它等于网络隔离。**

| 细节 | 为什么 |
|---|---|
| `127.0.0.1:1` 而非不存在主机名 | 端口 1 无人监听 → **立刻失败**；不存在主机名要走 DNS，拖慢每条命令 |
| **`NO_PROXY` 显式清空** | 继承宿主的 `NO_PROXY` 会让那些域**绕过黑洞** |

## ⑩ 破坏验证：8 条全抓到

| # | 破坏 | 抓到 |
|---|---|---|
| ① | 未提权也说 `'yes'` | **5 条** |
| ② | 提权也说 `'yes'` | **5 条** |
| ③ | 未实现后端编成 `'yes'` | 2 条 |
| ④ | `allow-hosts` 报告说谎 | 1 条 |
| ⑤ | `unknown` 当 enforced | 1 条 |
| ⑥ | `NO_PROXY` 不清空 | 1 条 |
| ⑦ | 提示不写「不要假设网络被隔离」 | 1 条 |
| ⑧ | 黑洞用不存在主机名 | 2 条 |

## ⑪ ★ 破坏 ④ 写三版才成功（又是 TS 收窄）

| 版本 | 问题 |
|---|---|
| 1 | `if (allow-all \|\| allow-hosts)` → 收窄 → TS2367 |
| 2 | 加 `if (allow-hosts) return enforced` → **同样收窄** → TS2367 |
| 3 | **不动控制流，只把 reason 换成"已强制"** → 报告说谎 ✅ |

> **破坏「返回值的分类」时，改报告文本比改控制流更容易绕过类型检查。**

## ⑫ ★ 一条既有测试的前提被改变

```ts
test('★★ succeeded / command-failed 没有 hint') → assert.equal(a.hint, '')
```

**现在 hint 还承载「网络未强制」** —— 即使命令成功。

**这是正确的行为变化**：模型必须知道「这次成功是在没有网络隔离下发生的」。

**改法**：断言「没有**恢复**提示」，并新增一条「有网络提示」。

## ⑬ ★★ §18 的 13 项 —— 现在全部有结论

| # | 项 | 结论 |
|---|---|---|
| U1 | confine seam | **PASS** |
| U2 | 硬链接逃逸 | **PASS** |
| U3/U4 | Job Object | **FAIL** |
| U5 | ACL 成本 | **0.137 ms**（730× 低于估计） |
| U6 | P1/P2 | **PASS**（46 ms） |
| **U7** | **WFP 提权** | **★ 本轮补完：需要管理员** |
| U8/U9 | 多工作区 / UI | **INCONCLUSIVE** |
| U10 | capability SID | **必需** |
| U11 | 命名管道 | listen OK / connect EPERM |
| U12 | `\\.\nul` | **可写** |

**第一段的"13 项全部有结论"这一条真正达成了。**

## ⑭ 验证

```text
network-policy 测试   18/18
全量测试              1,619 tests / 1,618 pass / 0 fail
破坏验证              8/8 抓到且还原干净
verify-probe          81 条断言（+8）
六脚本                全绿
```

## ⑮ 仍未完成

| 缺口 | 状态 |
|---|---|
| 网络策略表达 + 诚实报告 | **✅ 已完成** |
| **真正的网络隔离** | **做不到**（未提权装不了 WFP） |
| 配额（进程数/内存/CPU） | 未做 |
| macOS / Linux 后端 | 仅设计 |
| 提权账户路径 | 未做 |
| 隐藏账户 + 生命周期 | 未做 |
| 诊断 + 自修复（§9.4） | 未做 |
| P4（1MB 输出截断 <20ms）单测 | 未做（功能已实现，无性能门禁） |
