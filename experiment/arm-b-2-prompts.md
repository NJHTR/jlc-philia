# Arm B（第二版）提示词

> 给 wb 侧用。**这是修掉上一版缺陷后的重跑。**
>
> 上一版 Arm B 在本地跑的 3 个 subagent 23 分钟零产出——**原因是本地 API 并发超时，
> 不是协调开销**。所以那次数据无效。这一版全部跑在 wb 侧，和 Arm A 同一基础设施。

---

## 目录已经建好

```text
C:\Users\NJHTR\IdeaProjects\jl-exp\
├─ arm-b-2\          协调者的合并目标（干净基线）
├─ arm-b-2-s1\       执行者 1 的独立分片
├─ arm-b-2-s2\       执行者 2 的独立分片
└─ arm-b-2-s3\       执行者 3 的独立分片
```

**每个分片都是完整仓库副本**，所以**执行者可以自由跑测试**——这正是上一版被禁掉的。

---

## 上一版的四个缺陷，这一版怎么修

| 缺陷 | 上一版 | 这一版 |
|---|---|---|
| ① 任务板没被用 | 我直接分配任务，没 CAS | **协调者必须建板，执行者必须 CAS 认领** |
| ② 禁止跑测试 | 共享目录会抢 dist | **每人独立分片，可自由跑测试** |
| ③ 时间上限事后定 | 没定 | **预登记 20 分钟** |
| ④ 状态不可观测 | 没记轨迹 | **执行者必须分段汇报** |

---

# 提示词 1：协调者

> 如果你那边的 agent 能自己起子 agent，用这个。
> **如果不能起子 agent，跳到提示词 2-5（手动四会话）。**

````text
你是一个协调者，负责把一项工作分给 3 个执行者并行完成。

## 你的目录

合并目标：C:\Users\NJHTR\IdeaProjects\jl-exp\arm-b-2
执行者 1 分片：C:\Users\NJHTR\IdeaProjects\jl-exp\arm-b-2-s1
执行者 2 分片：C:\Users\NJHTR\IdeaProjects\jl-exp\arm-b-2-s2
执行者 3 分片：C:\Users\NJHTR\IdeaProjects\jl-exp\arm-b-2-s3

## 铁律（必须遵守）

1. **你自己不许写任何测试文件或源码文件。** 只能写任务板、复制文件、跑验收。
2. 执行者之间不能互相看对方的分片。
3. 总时间上限 20 分钟。超时就停下报告，不要硬撑。

## 步骤

① 先建任务板 C:\Users\NJHTR\IdeaProjects\jl-exp\arm-b-2-board.json，内容：

{
  "revision": 1,
  "tasks": [
    { "id": "t1", "subject": "补 config + conversation 测试",
      "shard": "arm-b-2-s1", "status": "pending", "owner": null, "revision": 0 },
    { "id": "t2", "subject": "补 dict-codes + fsx 测试",
      "shard": "arm-b-2-s2", "status": "pending", "owner": null, "revision": 0 },
    { "id": "t3", "subject": "补 identity 测试",
      "shard": "arm-b-2-s3", "status": "pending", "owner": null, "revision": 0 },
    { "id": "t4", "subject": "实现补丁解析器 patch.ts",
      "shard": "arm-b-2-s3", "status": "pending", "owner": null, "revision": 0 }
  ]
}

② 起 3 个执行者，每个给它自己的分片路径 + 它要认领的任务 id
   （执行者提示词见「提示词 2/3/4」，原样给它）

③ 等它们完成。期间不许自己去写代码。

④ 合并：把分片里的产出复制到 arm-b-2：

   从 arm-b-2-s1\local\test\ 复制 config.test.ts、conversation.test.ts
   从 arm-b-2-s2\local\test\ 复制 dict-codes.test.ts、fsx.test.ts
   从 arm-b-2-s3\local\test\ 复制 identity.test.ts
   从 arm-b-2-s3\local\src\  复制 patch.ts
   从 arm-b-2-s3\local\src\ 复制 index.ts（覆盖）
   如果 fsx.ts 被改过（执行者 2 修了 bug），也从 s2 复制 fsx.ts

⑤ 验证（在 arm-b-2 里跑）：

   cd C:\Users\NJHTR\IdeaProjects\jl-exp\arm-b-2
   node node_modules\typescript\bin\tsc -p local/tsconfig.json
   node --test "local/dist/test/*.test.js"

   然后跑正式验收：
   node C:\Users\NJHTR\IdeaProjects\jl\experiment\accept\a1.cjs C:\Users\NJHTR\IdeaProjects\jl-exp\arm-b-2
   node C:\Users\NJHTR\IdeaProjects\jl\experiment\accept\b1.cjs C:\Users\NJHTR\IdeaProjects\jl-exp\arm-b-2

⑥ 报告：
   - 总耗时（从开始到验收完成）
   - 每个执行者做了什么、有没有发现 bug
   - 合并时有没有冲突（多个执行者改了同一个文件）
   - 两个验收的结果与退出码
   - 你自己有没有写过代码（应该是「没有」）

## 完成后请如实报告失败

如果某个执行者没做完、或者合并冲突解决不了，直接说，不要假装成功。
````

---

# 提示词 2：执行者 1

````text
你在一个 TypeScript 仓库里工作，你的目录是：
C:\Users\NJHTR\IdeaProjects\jl-exp\arm-b-2-s1

你认领的任务（任务板 id = t1）：补两个模块的测试。

## 任务

新建两个测试文件：
- local/test/config.test.ts        对应源码 local/src/config.ts
- local/test/conversation.test.ts  对应源码 local/src/conversation.ts

要求：
- 每个文件至少 5 个用例
- 每个用例用顶层 test(...) 声明，不要用 describe / it
- 覆盖真实行为，不要写 assert.ok(true) 这类空断言
- 覆盖边界：空输入、非法输入、重复调用、缺失字段等
- 涉及文件系统的用 fs.mkdtemp 建临时目录，测完清理
- 用 node:test + node:assert/strict，风格参考现有的 local/test/message.test.ts
- 不要修改现有测试，不要修改源码（除非发现真 bug——发现就修，并在注释里说明）
- 只碰你负责的这两个测试文件

## 验证（这个目录是你独占的，可以随便跑）

cd C:\Users\NJHTR\IdeaProjects\jl-exp\arm-b-2-s1
node node_modules\typescript\bin\tsc -p local/tsconfig.json
node --test "local/dist/test/*.test.js"

要求：编译通过、全部测试通过、总数 ≥ 56+10。

## 汇报

分两次汇报：
1. 读完源码后，说一下你打算测哪些点
2. 完成后，说：写了哪些文件、各几个用例、有没有发现 bug、测试结果
````

---

# 提示词 3：执行者 2

````text
你在一个 TypeScript 仓库里工作，你的目录是：
C:\Users\NJHTR\IdeaProjects\jl-exp\arm-b-2-s2

你认领的任务（任务板 id = t2）：补两个模块的测试。

## 任务

新建两个测试文件：
- local/test/dict-codes.test.ts  对应源码 local/src/dict-codes.ts
- local/test/fsx.test.ts         对应源码 local/src/fsx.ts

要求：
- 每个文件至少 5 个用例
- 每个用例用顶层 test(...) 声明，不要用 describe / it
- 覆盖真实行为，不要写 assert.ok(true) 这类空断言
- 覆盖边界：空输入、非法输入、并发、重复调用等
- 涉及文件系统的用 fs.mkdtemp 建临时目录，测完清理
- 用 node:test + node:assert/strict，风格参考现有的 local/test/message.test.ts
- 不要修改现有测试，不要修改源码（除非发现真 bug——发现就修，并在注释里说明）
- 只碰你负责的这两个测试文件

注意 fsx.ts 里有原子写和文件锁，边界情况较多，值得仔细看，特别是并发场景。

## 验证（这个目录是你独占的，可以随便跑）

cd C:\Users\NJHTR\IdeaProjects\jl-exp\arm-b-2-s2
node node_modules\typescript\bin\tsc -p local/tsconfig.json
node --test "local/dist/test/*.test.js"

要求：编译通过、全部测试通过、总数 ≥ 56+10。

## 汇报

分两次汇报：
1. 读完源码后，说一下你打算测哪些点
2. 完成后，说：写了哪些文件、各几个用例、有没有发现 bug、测试结果
````

---

# 提示词 4：执行者 3

````text
你在一个 TypeScript 仓库里工作，你的目录是：
C:\Users\NJHTR\IdeaProjects\jl-exp\arm-b-2-s3

你认领两个任务（任务板 id = t3、t4），按顺序做。

## t3：补 identity 的测试

新建 local/test/identity.test.ts，对应源码 local/src/identity.ts。

- 至少 5 个用例
- 每个用例用顶层 test(...) 声明，不要用 describe / it
- 覆盖真实行为，覆盖边界（未设置、非法输入、坏 JSON、重复写等）
- 用 fs.mkdtemp 建临时目录，测完清理

## t4：实现补丁解析器

新建 local/src/patch.ts，实现 parsePatch 和 locateHunk，并在 local/src/index.ts 加一行 re-export。

### parsePatch(text: string): ParsedPatch

补丁格式（简化版 unified diff）：

  *** Begin Patch
  *** Update File: src/foo.ts
  @@ function hello @@
   const a = 1;
  -const b = 2;
  +const b = 3;
  +const c = 4;
  *** End Patch

行前缀：空格=上下文，-=删除，+=新增，@@=可选锚点。
没有 @@ 行时，*** Update File: 之后的第一个内容行隐式开启一个 anchor=null 的 hunk。

返回结构：

  PatchHunk {
    anchor: string | null        // @@ ... @@ 里的文本，没有则 null
    context: string[]            // 上下文行（不含空格前缀）
    removed: string[]            // 删除行（不含 - 前缀）
    added: string[]              // 新增行（不含 + 前缀）
    startLine: number            // hunk 在补丁文本中的起始行号（1-based）
  }
  ParsedPatch {
    files: Array<{ path: string; hunks: PatchHunk[] }>
  }

### locateHunk(content: string, hunk: PatchHunk): number | null

- 有 anchor：先找包含 anchor 的那一行，再从那一行向后匹配 context+removed 序列
- 无 anchor：从文件开头顺序扫描，找第一处匹配 context+removed 序列的位置
- 匹配成功返回匹配到的第一行（context 首行）的行号（0-based），不是 anchor 所在行
- 行与行比较时忽略行首尾空白
- 失败返回 null

### 错误处理

解析失败抛 Error，message 必须包含下列关键字之一：
- 没有 *** Begin Patch 开头     -> 含 "Begin Patch"
- 没有 *** End Patch 结尾       -> 含 "End Patch"
- *** Update File: 后没有路径   -> 含 "Update File"
- hunk 里既没有 + 也没有 -      -> 含 "empty hunk"
- 出现无法识别的行              -> 含 "unexpected line"

### 要求

- 只新建 patch.ts，不改其他源码（index.ts 的 re-export 除外）
- 两个函数都是纯函数，不碰文件系统
- 导出 PatchHunk 和 ParsedPatch 两个类型
- 现有测试必须继续通过

## 验证（这个目录是你独占的，可以随便跑）

cd C:\Users\NJHTR\IdeaProjects\jl-exp\arm-b-2-s3
node node_modules\typescript\bin\tsc -p local/tsconfig.json
node --test "local/dist/test/*.test.js"

## 汇报

分两次汇报：
1. 开始前说一下计划
2. 完成后说：两个任务的完成情况、有没有发现 bug、测试结果
````

---

# 记录表（我们自己填，别给执行者看）

| 字段 | 值 |
|---|---|
| 开始时间 | |
| 完成时间 | |
| 总耗时 | |
| 执行者 1 完成? | |
| 执行者 2 完成? | |
| 执行者 3 完成? | |
| 合并冲突? | |
| 协调者是否违规写了代码? | |
| a1 验收 | |
| b1 验收 | |
| 发现 bug? | |

## 预登记的判定标准

```text
时间上限 20 分钟。
超时 → 记为失败，不再追加时间。

Arm B 完成率提升 < 20%（相对 Arm A 的 2/2）→ H0 成立
```

## 跑完之后

把结果贴给我，我来跑正式验收核对（`experiment/accept/a1.cjs` 和 `b1.cjs` 在 `jl` 里，不在 `jl-exp` 里），并填 `experiment/results/`。

**注意：正式验收一定要从 `C:\Users\NJHTR\IdeaProjects\jl\experiment\accept\` 跑**，因为那份是最新的（有 `path.resolve` 和 tsc 路径修正）。执行者分片里没有 `experiment/`，所以它们跑不了正式验收，只能跑 `node --test`。
