# 第 125 轮 · 第二段第 17 步：apply_patch 接 FileFence —— **修了一个真实安全缺口**

> §17 第 17 步。
> **这是本轮最重要的产出：实测证明 apply_patch 能改写 `.git/config` 与 `.env`。**

## ① 产出

| 文件 | 变化 |
|---|---|
| `local/src/tools-write.ts` | 加 fence 检查（解析后、写盘前） |
| `local/test/tools-write-fence.test.ts` | **10 条测试** |
| `.loop/destroy-fence-wire.cjs` | 破坏验证（5 条） |
| `docs/permission-sandbox-design.md` | **v1.12**：新增 §30 |

## ② ★★ 实测确认的缺口（修复前）

```text
[②] apply_patch 改 .env        → ok=true，"SECRET=stolen"
[①] apply_patch 改 .git/config → ok=true，"PWNED\nline2"
[④] 越界路径                    → forbidden（已有检查生效）
```

**`DEFAULT_DENY_WRITE` 明确禁止这两类路径，但 `tools-write.ts` 从来没调用 `FileFence`。**

## ③ 后果不是理论风险

| 路径 | 后果 |
|---|---|
| `.git/config` | 改 `hooksPath` 能让 **git 执行任意命令** —— 提权路径 |
| `.env` | 写进去等于**种凭证** |
| `.github/workflows/*` | 改 CI = **让别人的 PR 在你的仓库跑代码** |

## ④ 根因：两道检查只做了一道

```text
resolveInWorkspace()  ① 有授权 ② 非绝对路径 ③ 在根内
                      ✗ 不知道 denyWrite 规则
                      ✗ 不做 realpath（符号链接逃逸）
FileFence             补的正是这两点 —— 但没被调用
```

## ⑤ 修复后实测

```text
.git/config → forbidden  deny-write-rule：.git/**    内容未变 ✅
.env        → forbidden  deny-write-rule：**/.env    内容未变 ✅
app.ts      → ok=true                                正常可写 ✅
```

## ⑥ 三个设计细节

**① 抛 `forbidden` 而不是 `invalid`**

这是**策略拒绝**，不是模型写错了补丁格式。
`invalid` 会让模型反复「修正」一个根本不该做的操作。

**② 用 `workspace-write` 而不是 `policy.mode`**

`apply_patch` 本身就是写操作 —— 它出现在这里就说明调用方允许写。
真正「能不能写」由第 16 步的闸门与审批决定。
**若这里再用 `read-only` 挡，会让「审批通过后仍写不了」—— 语义错。**

**破坏 ⑤（改成 read-only）抓到 2 条**，正是这个错误的证据。

**③ 检查在「解析之后、写盘之前」**

补丁约定是**要么全成，要么不做**。检查必须在计算与写盘之前。

**测试 `补丁里有一个禁写路径 → 整批都不写`** 直接钉住。

## ⑦ 破坏验证 5/5

| # | 破坏 | 抓到 |
|---|---|---|
| ① | 忽略 fence 的拒绝（缺口回归） | **6 条** |
| ② | deny 时仍然继续写 | **6 条** |
| ③ | `forbidden` → `invalid` | **6 条** |
| ④ | 不传 `workspaceRoot`（过度封锁） | 2 条 |
| ⑤ | 用 `read-only` 模式 | 2 条 |

**④⑤ 抓到的是「过度封锁」** —— 证明测试**同时**覆盖
「该拒的拒」与「该放的放」两个方向。

## ⑧ ★ 三条踩坑记录

### 坑 1：`'never-happens'` → TS2367

想用不存在的枚举值破坏，TS 报「类型无交集」→ 编译失败。

**改法**：`fenceResult.kind === 'deny' && Date.now() < 0` ——
运行时恒假但编译期不可知。

### 坑 2：字符串里的引号转义

想在生成脚本里写 `{ kind: 'allow' as const }` → 引号嵌套炸掉。

**改法**：改成「让 deny 分支条件恒假」而不是「伪造 allow 对象」。

### 坑 3：⑥ 不可观测

`op` 是 `'create'` 还是 `'write'`，`FileFence` 里**两者走同一条 deny 检查**
（都命中 `DEFAULT_DENY_WRITE`）→ 互换行为完全不变。

**按诚实原则删掉**（与第 119/122/124 轮同样处理）。

## ⑨ 验证

```text
tools-write-fence   10/10
全量测试            1,453 tests / 1,452 pass / 0 fail
破坏验证            5/5 抓到且还原干净
六脚本              全绿
```

## ⑩ 一条诚实标注

`FileFence` 的 TOCTOU 仍然存在（§7.5 已写明）：

> 解析到系统调用之间残留的 TOCTOU 通过写入前立即重新规范化来缩小，
> 并为该威胁模型所接受；内核严密边界需要 `openat2` 一类原语。

**本步缩小了这个窗口（检查点紧邻写盘），但没有消除它。**

## ⑪ 进度与下一步

```text
§17 已完成：1–17
外加：脚本解析修复（§27）
剩余：18–30
```

**下一步 §17 第 18 步：把 `env-policy` 接进 `run_command` 的实际执行路径。**

同样的模式（第三次）：`env-policy.ts`（第 5 步，27 条测试）已写好，
但 `sandbox-exec.ts` 的 `execConfined` **没调用它** ——
命令跑的时候仍然继承全部环境变量。
