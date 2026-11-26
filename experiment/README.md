# 对照实验运行手册

| 项 | 内容 |
|---|---|
| 版本 | v0.1 |
| 日期 | 2026-11-26 |
| 配套 | [`../docs/experiment-plan.md`](../docs/experiment-plan.md) |
| 当前范围 | **最小版本：A1 + B1，各 3 次** |

---

## 1. 本目录有什么

```text
experiment/
├─ tasks/
│  ├─ A1.md          任务说明（两组逐字共用）
│  └─ B1.md
├─ accept/
│  ├─ a1.cjs         验收脚本（机械判定）
│  └─ b1.cjs
└─ runs/             执行产出（不进 git，见 §7）
```

**验收脚本的用法：**

```bash
node experiment/accept/a1.cjs <仓库路径>
node experiment/accept/b1.cjs <仓库路径>
# 退出码 0 = 通过，1 = 失败
```

---

## 2. 已验证：验收脚本现在会失败

这是**最关键的一步验证**——如果验收在"什么都没做"的仓库上也通过，整个实验无效。

```text
=== A1 验收 ===
测试总数: 56  pass: 55  fail: 0
失败:
  ✗ 缺少测试文件: local/test/config.test.ts
  ✗ 缺少测试文件: local/test/conversation.test.ts
  ✗ 缺少测试文件: local/test/dict-codes.test.ts
  ✗ 缺少测试文件: local/test/fsx.test.ts
  ✗ 缺少测试文件: local/test/identity.test.ts
  ✗ 测试总数 56，要求 >= 76
退出码: 1     ← 正确失败

=== B1 验收 ===
✗ 缺少 local/src/patch.ts
退出码: 1     ← 正确失败
```

**〔为什么先跑这个〕** 因为验收脚本自己也会写错。先确认它"该失败时失败"，再信任它"该通过时通过"。

### 2.1 已验：正路径能通过（B1）

只验"该失败时失败"是不够的——如果正路径根本走不通，6 次 B1 运行会全灭。所以用一份参考实现**预跑了一次**（跑完即删，不进仓库）：

```text
=== B1 验收 ===  通过 8/8   ✓ B1 通过   退出码 0
```

这一步顺手挖出两个真问题，都已修：

| 问题 | 症状 | 处理 |
|---|---|---|
| `b1.cjs` 把 `argv[2]` 直接丢给 `require()` | 传相对路径时 `Cannot find module '.tmp-...\local\dist\src\patch.js'`，脚本误报"导入失败" | 改成 `path.resolve(repoArg)` |
| 任务文本没说匹配要忽略空白 | 补丁里 ` const a = 1;` 剥掉前缀后是 `const a = 1;`，而目标文件里是 `  const a = 1;`（有缩进）。**精确比较一律返回 null**，用例 5/7 必假失败 | `tasks/B1.md` 与 brief 都补了"忽略行首尾空白" |

**〔A1 的正路径〕** 没跑完整预演（要写 25 个真测试，等于替 Arm A 做一遍）。但它的机械链路已经间接验过：干净的仓库上能正确解析出"56 tests / fail 0"（说明 `npx tsc` + glob + 汇总解析都通），阈值 56+25=81 ≥ 76 是算术。风险只剩"5 个文件各 5 个 `test(`"这条计数，正则很简单。

**〔顺带确认〕** `a1.cjs` 按 `^\s*test\s*\(` 计数，写成 `it(` 会被判 0 个用例。已要求两份任务说明都点明"用顶层 `test(` 声明"。

---

## 3. 隔离：每次运行一个 git worktree

**〔为什么必须隔离〕** 否则第二次运行会看到第一次的产出，等于作弊。

```bash
# 从同一个提交切出独立工作树
git worktree add ../jl-exp/arm-a-run1 2a06a5f
git worktree add ../jl-exp/arm-b-run1 2a06a5f
```

**「local/」零依赖，所以不需要 pnpm install。** 只需要根目录的 `node_modules`（提供 `tsc`）——worktree 里没有，所以用 `NODE_PATH` 或直接复制：

```bash
# 最简做法：worktree 里模拟 node_modules
# 或者直接在原仓库跑，但每次 git stash + checkout 干净状态
```

**〔实测建议：用文件复制，不用 worktree〕**

因为 worktree 需要处理 `node_modules` 的软链接问题。更简单的做法：

```powershell
# 每次运行前
Copy-Item -Recurse -Exclude node_modules,dist,.git 'jl' 'experiment\runs\arm-a-run1'
Copy-Item -Recurse 'jl\node_modules' 'experiment\runs\arm-a-run1\node_modules'
```

**〔代价〕** 每次复制约几十 MB。可接受。

**〔更简单的替代〕** 如果嫌复制麻烦，用 **git stash + 分支**：

```bash
git checkout -b exp/arm-a-run1 2a06a5f
# ... 执行 ...
git checkout main
```

**但这会污染仓库历史。** 且两组不能并行。

**〔我的建议〕** 用 `git worktree` + 在 worktree 里建一个指向原 `node_modules` 的 junction/symlink：

```powershell
New-Item -ItemType Junction -Path 'jl-exp\arm-a-run1\node_modules' -Target 'jl\node_modules'
```

Windows 的 junction 不需要管理员权限。

---

## 4. 运行矩阵

最小版本：**2 个任务 × 2 组 × 3 次 = 12 次运行**

| 运行 id | 组 | 任务 | 工作树 |
|---|---|---|---|
| `a1-a-1` | Arm A（单 Agent） | A1 | `jl-exp/arm-a-a1-1` |
| `a1-a-2` | Arm A | A1 | `jl-exp/arm-a-a1-2` |
| `a1-a-3` | Arm A | A1 | `jl-exp/arm-a-a1-3` |
| `b1-a-1` | Arm A | B1 | `jl-exp/arm-a-b1-1` |
| `b1-a-2` | Arm A | B1 | `jl-exp/arm-a-b1-2` |
| `b1-a-3` | Arm A | B1 | `jl-exp/arm-a-b1-3` |
| `a1-b-1` | Arm B（多 Agent） | A1 | `jl-exp/arm-b-a1-1` |
| `a1-b-2` | Arm B | A1 | `jl-exp/arm-b-a1-2` |
| `a1-b-3` | Arm B | A1 | `jl-exp/arm-b-a1-3` |
| `b1-b-1` | Arm B | B1 | `jl-exp/arm-b-b1-1` |
| `b1-b-2` | Arm B | B1 | `jl-exp/arm-b-b1-2` |
| `b1-b-3` | Arm B | B1 | `jl-exp/arm-b-b1-3` |

---

## 5. 两组的具体做法

### Arm A：单 Agent

```text
给执行者一份 tasks/A1.md（或 B1.md）的完整内容
它自己完成，不拆任务
做完后跑验收
```

**关键：不要提"实验""对照""Arm"任何字样。**

### Arm B：多 Agent

```text
① 协调者读 tasks/A1.md
② 协调者写任务板 ~/.jlc-experiment/board.json（5 个子任务，A1 对应 5 个模块）
③ 协调者起 3 个执行者，每个给：任务板路径 + 自己的子任务
④ 执行者认领（CAS），完成后回报
⑤ 协调者汇总，跑验收
```

**关键约束：协调者不许直接改产出文件。** 它只能写任务板 + 汇总。

**〔为什么〕** 否则多 Agent 退化成"一个干活 + 三个旁观"。

---

## 6. 指标记录表

每次运行记一行：

| 运行 id | 组 | 任务 | 验收 | 耗时(分) | token | 介入次数 | 失败类型 |
|---|---|---|---|---|---|---|---|
| a1-a-1 | A | A1 | | | | | |
| a1-a-2 | A | A1 | | | | | |
| a1-a-3 | A | A1 | | | | | |
| b1-a-1 | A | B1 | | | | | |
| ... | | | | | | | |

**字段定义：**

| 字段 | 怎么取 |
|---|---|
| **验收** | `pass` / `fail`，跑验收脚本得出 |
| 耗时 | 从下达任务到验收完成 |
| token | 会话总量（工具会显示） |
| 介入次数 | 人说话的次数（纠正、追问都算） |
| 失败类型 | `WRONG_ANSWER` / `INCOMPLETE` / `LOOP` / `LOST_CONTEXT` / `CONFLICT` / `OVERCOORD` |

---

## 7. runs/ 不进 git

产出目录加进 `.gitignore`——它们是实验数据，不是代码。

---

## 8. 判定

按 [`../docs/experiment-plan.md`](../docs/experiment-plan.md) §5.3 的预登记标准：

```text
Arm B 的验证后完成率提升 < 20%  →  H0 成立
  → 多 Agent 不值得
  → 任务板 / 租约 / 委派 / A2A 全部不做
```

**〔预登记的意义〕** 数据出来了再定标准，总能找到"再调调就好了"。**现在定死。**

**〔最小版本的判定简化〕**

因为只有 2 个任务，样本很小。所以最小版本只回答**方向性问题**：

| 观察 | 含义 |
|---|---|
| A1（可并行）Arm B 明显更快或质量更高 | 多 Agent 有优势区间 → 值得继续 |
| A1 Arm B **没有**优势 | 连最可并行的任务都无优势 → **H0 很可能成立** |
| B1（串行）Arm B 更慢 | 符合预期（协调开销），不算失败 |
| B1 Arm B 反而更快 | 可疑，检查是不是协调者自己干了活 |

---

## 9. 执行清单

```text
[ ] 1. 确认验收脚本在干净仓库上失败（已完成 ✓）
[ ] 2. 建立 3 个 worktree 给 Arm A + 3 个给 Arm B（或按 §3 的简化方案）
[ ] 3. 给评审 agent 发 Arm A 的任务说明（不含"实验"字样）
[ ] 4. 我跑 Arm B
[ ] 5. 收集 12 次运行的结果
[ ] 6. 填记录表
[ ] 7. 按预登记标准判定
```

---

## 10. 现在缺什么

| 项 | 状态 |
|---|---|
| A1 / B1 任务说明 | ✅ 已写 |
| 验收脚本 | ✅ 已写，失败路径与 B1 通过路径都已验（§2 / §2.1） |
| 运行手册 | ✅ 本文 |
| **worktree 隔离脚本** | ⏳ 待写（§3 给了思路） |
| **Arm A 的说明文本（可直接发给评审 agent）** | ✅ `brief-arm-a.md` |
| **Arm B 的任务板格式** | ⏳ 待定 |

**〔下一步〕** worktree 隔离脚本。另注意 `a1.cjs` / `b1.cjs` 都用 `npx tsc`，worktree 里没有 `node_modules` 时 `npx` 会去联网装 typescript——要么按 §3 做 junction，要么把 `npx tsc` 换成显式路径。
