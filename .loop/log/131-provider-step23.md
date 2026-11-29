# 第 131 轮 · 第二段第 23 步：`SandboxProvider` 实现 —— **整条链第一次真正闭合**

> §17 第 23 步。补上第 130 轮发现的"终点存在但中间没有 provider"的缺口。

## ① 产出

| 文件 | 内容 |
|---|---|
| `local/src/sandbox-provider.ts` | **约 300 行**，零外部依赖 |
| `local/test/sandbox-provider.test.ts` | **18 条测试** |
| `.loop/destroy-sp.cjs` | 破坏验证（10 条） |
| `docs/permission-sandbox-design.md` | **v1.18**：新增 §36 |

## ② ★★★ 跨语言契约：字段名不同，写错**不会报错**

| TS 侧 | Rust 侧 |
|---|---|
| `workspaceRoot` | `workspace` |
| `mode` | `write_scope` |
| `extraWritableRoots` | `temp_dir` |

**Rust 侧 `#[serde(default)]` 会静默用默认值；serde 默认忽略未知字段。**
**写错字段名 = 策略静默失效。**

所以把 `RustPolicy` 写成 TS 类型。**实测证明它有效**：

```text
error TS2561: 'workspaceRoot' does not exist in type 'RustPolicy'.
  Did you mean to write 'workspace'?
```

**类型把跨语言契约错误拦在编译期。**

## ③ ★ `mode` → `write_scope`

| mode | write_scope | 为什么 |
|---|---|---|
| `read-only` | `'none'` | 沙箱值域是 `none`/`workspace`/`fs`，语义是「允许写到哪」 |
| `workspace-write` | `'workspace'` | —— |
| `danger-full-access` | **抛错** | 返回 `'fs'` 是最宽松的值 = 危险的默认 |

## ④ ★ 两个"宁可报错也不静默"

**① 多个额外可写根 → 抛错**（Rust 只认一个 `temp_dir`）
静默丢弃会让「我以为授权了三个目录」变成「只授权了一个」，且无提示。

**② `danger-full-access` 的映射抛错** —— 让误用立刻暴露。

## ⑤ ★★ policy.json 必须放在工作区外

```ts
policyDir: path.join(jlcHome, 'run')   // 不是 ws
```

**因为 agent 能写工作区 —— 于是它就能改 policy.json。**
**那是把安全策略交给被约束者。**

## ⑥ ★★★ 端到端实测：整条链第一次真正闭合

```text
会话临时目录: <jlcHome>/sandbox-tmp/a-code-sess1
provider.probe() = true
confine 产物: program=jlc-sandbox.exe  backend=windows-restricted-token
policy.json = <jlcHome>/run/policy-<pid>-<ts>-1.json

[A] 成功        → exit=0, class=succeeded, "E2E-OK"     ✅
[B] 写工作区外  → 实际写入=false                         ✅ 沙箱挡住
[C] 写临时目录  → 实际写入=true                          ✅ session-temp + D3
[D] 凭证        → NOT-VISIBLE                            ✅ env 裁剪
[E] npm         → exit=0, "10.9.2"                       ✅ PATHEXT 解析
清理临时目录    → 成功                                   ✅
```

**第一次把 `session-temp → provider → confine → sandbox → run_command`
全部串起来跑通。**

## ⑦ 破坏验证 10/10

| # | 破坏 | 抓到 |
|---|---|---|
| ① | 序列化时改 `workspace` → `workspaceRoot`（绕类型） | 2 条 |
| ②–⑩ | 值域错 / 危险默认 / 静默丢弃 / 静默无隔离 / 并发覆盖 / probe 撒谎 / 覆盖已有根 | 各 1 条 |

**①② 的写法值得记**：直接改字段名会编译失败（类型挡住了），
所以要**绕过类型** —— 用 `JSON.stringify(...).replace()` 改键名，
模拟「有人绕过了类型系统」。

## ⑧ ★ 一个接口摩擦点（如实标注）

`SandboxProvider.confine` 是 **async**，而 `run_command` 的 `confine` 回调
是**同步签名**。两者不匹配。

**当前绕过方式**：调用方预先 `await confine` 一次拿到模板，
再用同步闭包改 argv。

**这是接口设计问题，不是实现问题** —— 记录为待改进项。

## ⑨ 验证

```text
sandbox-provider   18/18
全量测试           1,533 tests / 1,532 pass / 0 fail
破坏验证           10/10 抓到且还原干净
六脚本             全绿
```

## ⑩ ★★ 仍未完成（更新后的诚实清单）

| 缺口 | 状态 |
|---|---|
| `SandboxProvider` 实现 | **✅ 已完成** |
| policy.json 生成 | **✅ 已完成** |
| `session-temp` 接线 | **✅ 已完成（端到端实测过）** |
| `run_command` 的 confine 同步/异步不匹配 | **待改进** |
| 「被拒」映射成 126 | **架构限制** |
| **`serve.ts` 里的真实装配** | **未做** —— 端到端是在探针里手工装配的，产品入口还没接 |

## ⑪ 下一步

**把这条链接进 `serve.ts` 的真实工作流** ——
现在是「组件齐了、探针能跑，但产品入口没接」。

这是第 130 轮那个教训的延续：**端到端在探针里跑通 ≠ 产品里跑通。**
