# 第 126 轮 · 第二段第 18 步：env-policy 接进 execConfined —— **凭证不再泄漏**

> §17 第 18 步。**第三次「模块存在但不生效」，第三次都是真缺口。**

## ① 产出

| 文件 | 变化 |
|---|---|
| `local/src/sandbox-exec.ts` | 341 → 373 行（加 env 裁剪） |
| `local/test/sandbox-exec-env.test.ts` | **10 条测试** |
| `local/test/sandbox-exec.test.ts` | 1 条改断言 + 1 条新增 |
| `.loop/destroy-env-wire.cjs` | 破坏验证（4 条） |
| `docs/permission-sandbox-design.md` | **v1.13**：新增 §31 |

## ② ★★ 实测确认的缺口

```text
注入 ANT_API_TOKEN = sk-probe-1234567890abcdef
→ 沙箱内读到 "sk-probe-1234567890abcdef"      ★ 明文泄漏

注入 DB_PASSWORD = hunter2
→ 沙箱内看到 ["ANT_API_TOKEN","DB_PASSWORD"]
```

**`env-policy.ts`（第 5 步，27 条测试）已写好，但 `execConfined` 用 `{ ...cmd.env }` 原样传。**

**本机 `~/.claude/settings.json` 里就有真 `ANTHROPIC_AUTH_TOKEN`** ——
任何命令跑一次 `env` 就能拿到。

## ③ 修复后实测

```text
[③] 注入假凭证后，沙箱内看到: []        （之前两个变量名）
[④] 能读到值吗: NOT-VISIBLE             （之前明文）
```

## ④ 接法：三个理由放在执行点

| # | 理由 |
|---|---|
| 1 | `execConfined` 是所有命令的**唯一出口** —— 放这里不会漏 |
| 2 | 调用方不需要知道凭证规则 |
| 3 | 与 FileFence 同一思路：**在执行点做，不在调用点做** |

**默认就是裁剪**（不是全继承）—— "忘了传 policy 就裸奔"是最糟的默认。
**破坏 ② 抓到 5 条**，正是这个默认的安全价值。

## ⑤ ★★ 一个必须如实记录的约束

**两条测试挂了，查下来不是 bug：**

```text
inherit=none 但仍看到 12 个变量：
  HOMEDRIVE HOMEPATH LOGONSERVER ONLY PATH SYSTEMDRIVE
  SYSTEMROOT TEMP USERDOMAIN USERNAME USERPROFILE WINDIR

exclude ^TEMP$ 后 TEMP 仍在
```

**原因：Windows 在进程创建时由系统填充**（CSRSS / 登录会话），不由我们传的 `env` 决定。

**这是设计约束，不是缺陷。** 我们能控制**传什么**，不能控制**系统补什么**。

**好消息：这 12 个都是无害的路径/身份变量，不含凭证。**
凭证不是系统注入的，所以 `exclude` 拦得住 —— **三条 ★★★ 测试证明。**

**处理方式**：改成**断言真实行为**，而不是让它们通过。

> **把约束写成可执行的断言，比留一句模糊的注释可靠。**

## ⑥ 破坏验证 4/4

| # | 破坏 | 抓到 |
|---|---|---|
| ① | 用原始 env 不裁剪 | **8 条** |
| ② | 默认策略改「全继承」 | **5 条** |
| ③ | `buildEnv` 结果不用 | **8 条** |
| ④ | 把 `set` 也丢掉 | 3 条 |

**④ 证明「显式注入仍然有效」也被覆盖。**

## ⑦ ★ 一条既有测试被正确行为变化打破

```ts
env: { JLC_TEST_VAR: 'v1' }
assert.match(r.stdout, /JLC_TEST_VAR/);   // ← 裁剪生效后必然挂
```

**这是正确的行为变化，不是回归** —— `JLC_TEST_VAR` 不在 `CORE_ENV_KEEP` 里。

**改法**：断言它**被排除**，并新增一条证明 `envPolicy.set` 仍有效。

> **行为变化时，改断言要说明「这是正确的变化」，而不是悄悄改掉。**

## ⑧ ★ 三次「模块存在但不生效」的完整谱系

| 步 | 模块 | 测试数 | 缺口后果 |
|---|---|---|---|
| 16 | `approval.ts` / `violation.ts` | 27 | 审批与审计**完全没生效** |
| 17 | `file-fence.ts` | 22 | apply_patch 能改 `.git/config` 与 `.env` |
| **18** | `env-policy.ts` | 27 | 凭证**明文泄漏**到沙箱内命令 |

**三次都是「写了模块 + 测试全绿，但没接进真实路径」。**

> **这是本项目最危险的一类问题：**
> **看起来做完了，实际上一次都没生效。**

**现在的做法**：每写完一个安全模块，下一步必须问
「**它被谁调用？如果答案是"没人"，那就是没做完**」。

## ⑨ 验证

```text
sandbox-exec-env   10/10
全量测试           1,464 tests / 1,463 pass / 0 fail
破坏验证           4/4 抓到且还原干净
六脚本             全绿
```

## ⑩ 进度与下一步

```text
§17 已完成：1–18
外加：脚本解析修复（§27）
剩余：19–30
```

**下一步 §17 第 19 步：`exit-classify` 接进 `execConfined` 的返回值。**

**第四次同样的模式** —— `exit-classify.ts`（第 6 步，25 条测试）已写好，
但 `ExecResult` 只给 `exitCode`，**没有 `class` 字段**，
调用方仍然得自己判定。
