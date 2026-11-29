# 第 107 轮 · 第一段续：保活组拆解为"两个都必需"

> 目标第一段：消除 §18 的不确定。
> 本轮测 U10（0xC0000142 触发条件）、U9（私有桌面）、U8（capability SID）。

## ① U10：缺哪个 SID 会让子进程起不来 —— PASS

### 方法

给沙箱加**诊断钩子** `JLC_SB_DROP`（环境变量，默认空 = 三个 SID 全保留），
逐项剥离 restricting SID：

```text
JLC_SB_DROP=logon          去掉 logonSid
JLC_SB_DROP=everyone       去掉 Everyone
JLC_SB_DROP=ws             去掉 workspaceSid
JLC_SB_DROP=logon,everyone 组合
```

### 实测

| 变体 | 退出码 | 能否执行 |
|---|---|---|
| **基线**（logon + Everyone + ws） | 0 | ✅ **OK** |
| 去掉 **logonSid** | 1 | ❌ FAIL |
| 去掉 **Everyone** | 1 | ❌ **FAIL** ★ |
| 去掉 **workspaceSid** | 0 | ✅ OK（但失去写权限） |
| 三个全去掉 | 1 | ❌ FAIL |

### ★ 结论：两个都必需

设计 §7.1 原文：

> 保活组（登录 SID + Everyone）在两种模式下都存在：
> 没有它，早期 DLL 初始化会以 `0xC0000142` 死亡……

**实测把它拆细了：**

```text
logonSid   去掉 → 失败   ← 必需
Everyone   去掉 → 失败   ← ★ 也必需（原文档没说清"缺一不可"）
workspaceSid 去掉 → 仍能跑，但写不了工作区
```

**所以"保活组"不是"logonSid 为主、Everyone 为辅"，而是两个都必须给。**

**这条要写死** —— 否则实现时可能为了"最小化 SID 列表"去掉 Everyone。

### 设计已改

- §7.1 补实测表 + 明确"缺一不可"
- §23 完整记录实验
- 新增验收 43/44
- 新增破坏验证 ㉑㉒

## ② U9：私有桌面 —— INCONCLUSIVE

```text
现状：传 lpDesktop="winsta0\default"，命令能跑（exit=0）
→ 证明「默认桌面足够运行」
→ **不能**证明「不需要私有桌面」
```

**为什么不能给 PASS**：私有桌面防的是 **UI 泄漏 / 剪贴板串扰**，
这类风险本探针测不了。**说 PASS 会把"没测"包装成"已解决"。**

## ③ U8：capability SID —— INCONCLUSIVE

```text
现有实现只有**单工作区根**（pickWorkspaceRoot 取第一个）
→ "多工作区是否需要 capability SID"在当前代码里测不了
```

**不能拿"单工作区能跑"当作"双 SID 够用"的证据。**
要测得先实现多工作区授权（§16 E10）。

## ④ ★ 诊断钩子的纪律

`JLC_SB_DROP` 是**诊断工具**，不是功能：

```text
· 默认空 → 三个 SID 全保留，正常行为完全不变
· 只在剥离时往 stderr 打一行说明（实验可追溯）
· 不进生产配置、不暴露给模型、不写进 policy.json
```

**为什么强调**：如果这类"能削弱隔离的开关"变成配置项，
它就成了一个**绕过沙箱的正规入口**。
**诊断钩子必须是环境变量 + 默认关闭。**

## ⑤ 重建沙箱回归验收（原来被删了）

第 98 轮我删掉了 `verify-sandbox.cjs`，导致沙箱行为**没有回归防线**。

本轮的 `verify-sandbox2.cjs`（**11 条**）补上，并与文档核验分开：

| 脚本 | 查什么 |
|---|---|
| `verify-perm*` | 文档说得对不对 |
| **`verify-sandbox2`** | **二进制做得对不对** |

**11 条全过**，包括本轮新加的两组：

```text
★ 去掉 logonSid → 失败（必需）
★ 去掉 Everyone → 失败（也必需）
★ 去掉 workspaceSid → 仍能启动（只影响写）
★ 跨边界硬链接被拒（EPERM）
```

**最后四条的价值**：把 §21/§23 的实测结论变成**可复现的回归**，
而不是只写在文档里。

## ⑥ 五轮 + 回归验收

| 脚本 | 断言 | 状态 |
|---|---|---|
| `verify-perm` | 135 | ✅ |
| `verify-perm-facts` | 57 | ✅ |
| `verify-perm-coverage` | 163 | ✅ |
| `verify-goal` | 64 | ✅ |
| `verify-probe` | **56** | ✅ |
| `verify-sandbox2`（新） | **11** | ✅ |

**合计 486 条断言。**

## ⑦ 进度

```text
§18 的 13 项：
  已结论 9 项
    U1 confine ✓PASS
    U2 硬链接 ✓PASS（推翻设计）
    U3 Job 位置 ✓FAIL（推翻设计）
    U4 KILL_ON_CLOSE ✓FAIL
    U5 ACL 成本 ✓PASS（推翻估算）
    U6 性能 3 项 ✓PASS + 1 INCONCLUSIVE
    U7 WFP 引擎 ✓PASS（部分）
    U10 保活组 ✓PASS（拆细）
  待测 4 项
    U8 capability SID（INCONCLUSIVE，需多工作区）
    U9 私有桌面（INCONCLUSIVE，测不了 UI 风险）
    U11 命名管道/设备对象
    U12 只读 sink（\\.\nul）
    U12/U13 诊断修复
    U7b/U7c WFP 过滤器
```

**目标保持 active** —— 第一段还有 4 项待测。

## 结果

**PASS**。文档升 **v1.5**（2,970 行 / 25 章）；
**保活组结论从"两个组成"细化为"两个缺一不可"**；
U8/U9 如实标 INCONCLUSIVE；
重建沙箱回归验收（11 条）；
全量测试 1,159 tests / 1,158 pass / 0 fail。
