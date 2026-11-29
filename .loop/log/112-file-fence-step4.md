# 第 112 轮 · 第二段第 4 步：FileFence（与沙箱共享规则）

> §17 第 4 步，验收 18。
> 本轮发现一个**真 bug**（空根），并修了一处**测试前提错误**。

## ① 产出

| 文件 | 内容 |
|---|---|
| `local/src/file-fence.ts` | **292 行**，零依赖 |
| `local/test/file-fence.test.ts` | **22 条测试** |
| `.loop/destroy-fence.cjs` | 破坏验证（9 条，支持 `edits[]`） |
| seam 测试 | +2 条（空根过滤） |

## ② ★★ 这条硬要求是怎么落到代码里的

```text
FileFence 与沙箱必须共享同一个 writableRoots() 与同一个 denyWrite 判定函数。
```

**做法：`file-fence.ts` 不自己算，直接 `import`。**

```ts
import { DEFAULT_DENY_WRITE, matchesAny } from './permission-check.js';
import { isUnderWritableRoot, writableRoots } from './sandbox-seam.js';
```

**这是刻意的**：让"漂移"在**类型层面**就不可能 ——
没有第二份实现，也就没有第二份会被改错的实现。

### 怎么证明"真的共享"（验收 18）

| 测试 | 怎么证明 |
|---|---|
| `验收 18：围栏与权限判定对 .git 的结论一致` | 两条路都拒绝 |
| `验收 18：围栏用的 deny 规则就是 DEFAULT_DENY_WRITE` | 围栏报的 `rule` 必须能在常量里找到 |
| `验收 18：围栏的根就是 writableRoots() 的输出` | 根内 allow / 根外 deny |
| `共享的 glob 匹配` | 围栏命中 ⟺ `matchesAny` 命中 |

**破坏 ④（不共享 DEFAULT_DENY_WRITE）抓到 4 条** —— 这条硬要求被充分覆盖。

## ③ ★ 围栏不是内核边界（DSH 的话要记住）

> 围栏是在**可信代码中检查模型控制路径的策略，而非内核边界**。
> **不可信代码的内核级隔离仍由 `ctx.shell` 负责。**

所以：
- `FileFence` 保护 **Node 侧直接改文件**那条路（apply_patch 等）
- `run_command` 走内核级沙箱
- **两者共享同一套规则** ← 这才是关键

## ④ ★ 符号链接逃逸：realpath 是必需的，不是"额外保险"

词法比较看不出符号链接：

```text
工作区/link-out → 指向 tmpdir
词法上 link-out/evil.txt 在工作区内，实际在 tmpdir/evil.txt
```

**测试双保险验证这一点：**

| 测试 | 断言 |
|---|---|
| `符号链接指向根外 → deny` | 开启 realpath 时拒绝 |
| `关掉 realpath 时…会被放过` | **关掉后确实拦不住** |

**第二条测试的价值**：它证明 realpath **必需** ——
如果它也变成 deny，说明别的地方也在挡，那时要重新审视前提。

## ⑤ ★★ rename 必须检查两个路径

```text
rename = 删除源 + 创建目标
只查目标 → 等于允许"把工作区外的文件搬进来"（读+写两个越界）
```

**四条测试覆盖：**

| 场景 | 结论 |
|---|---|
| 缺 `from` | deny（调用方 bug 按拒绝处理） |
| 源在根外 | deny |
| 目标在根外 | deny |
| 两边都在根内 | allow |
| 源命中 deny 规则 | deny |

**破坏 ②（只查目标）抓到 2 条。**

## ⑥ ★★ 真 bug：空根没被过滤

### 现象

```
writableRoots({ workspaceRoot: '' })  →  [""]
```

**列表里有个空字符串根。**

### 为什么危险

`isUnderWritableRoot` 里有 `if (root === '') continue` 兜住了，
所以"碰巧"没错。但那是**两个缺陷互相掩盖**：

```text
缺陷 1：writableRoots 不该把空根放进列表
缺陷 2：isUnderWritableRoot 不得不跳过空根
```

一旦有人为了性能去掉跳过逻辑，空根会变成"匹配一切"或"什么都不匹配"
—— 取决于实现细节，两种都危险。

### 修法

在 `writableRoots` 里就过滤：

```ts
if (base !== '') out.push(base);
```

**返回值的语义变得干净**：要么真实路径，要么空列表。

**新增 2 条测试钉住**（`空根被过滤`、`额外可写根里的空串也被过滤`）。

## ⑦ ★ 一处测试前提错误（不是实现问题）

破坏 ⑥ 一开始抓不到。查下来是我的**测试前提错了**：

```ts
// 我以为这样能造出"没有可写根"
{ mode: 'workspace-write', workspaceRoot: '' }
```

但 `resolve('')` 返回 **cwd**，所以可写根变成了 cwd —— **不是空**。
那条"空根 → 放行"的分支根本没被走到，破坏当然抓不到。

**修法**：
1. 先修实现（过滤空根），让这个场景真的成立
2. 测试里**显式断言前提**：`assert.deepEqual(writableRoots(policy), [])`

> **测试必须断言自己的前提**，否则前提变了测试会"假通过"。

## ⑧ 破坏验证：9 条全部抓到

| # | 破坏 | 抓到 |
|---|---|---|
| ① | 跳过 realpath 兜底 | 1 条 |
| ② | rename 只查目标 | 2 条 |
| ③ | rename 缺 from 时放行 | 1 条 |
| ④ | **不共享 DEFAULT_DENY_WRITE** | **4 条** |
| ⑤ | read-only 不拒绝写 | 1 条 |
| ⑥ | 可写根为空放行（打两层） | 1 条 |
| ⑦ | 两处包含检查都失效 | **6 条** |
| ⑧ | 工作区根本不拒绝 | 1 条 |
| ⑨ | `fencePolicyOf` 不合并 agent deny | 1 条 |

**同时重跑了 seam 的 7 条破坏** —— 改 `writableRoots` 没破坏原有性质。

## ⑨ ★ 破坏验证的三次"破坏无效"

| 问题 | 原因 | 修法 |
|---|---|---|
| ① 编译失败 | `if (false)` 让 TS 把变量推断成 `never` | 改运行时才为假的条件 |
| ⑥ 没抓到 | 只破坏一层，另一层顶上 | 同时打两层 |
| ⑦ 没抓到 | 包含检查有两处 | 同时打两处 |

**规律：当一处逻辑有多层保护时，破坏必须"打穿"全部，否则测不出来。**
这不是测试弱，是实现有冗余（好事）。

## ⑩ 验证

```text
local 测试     1,278 tests / 1,277 pass / 0 fail（+24）
六脚本         503 条断言全绿
破坏验证       fence 9/9 + seam 7/7，全部还原干净
```

## ⑪ 下一步

§17 第 5 步：**环境变量策略**（§11），验收 8。

那条的关键是"默认排除密钥"——本机 `settings.json` 里就有明文 token，
这是真实威胁而不是假想。
