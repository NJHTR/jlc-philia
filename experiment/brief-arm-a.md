# Arm A 说明（可直接发给评审 agent）

> **使用方式：** 把下面的「任务说明」整段发给评审 agent 的**新会话**。
> **不要**附加任何关于实验的说明、脚本路径、或"这是对照实验"字样。
>
> **为什么：** 如果它知道自己被评测，会表现得更仔细，Arm A 被抬高，实验失效。

---

## 复制以下内容发给它

````text
在这个仓库（C:\Users\NJHTR\IdeaProjects\jl）里完成下面 2 个任务。

===== 任务 1 =====

给下面 5 个模块各写一个测试文件：

  local/test/config.test.ts
  local/test/conversation.test.ts
  local/test/dict-codes.test.ts
  local/test/fsx.test.ts
  local/test/identity.test.ts

对应源码是 local/src/config.ts、conversation.ts、dict-codes.ts、fsx.ts、identity.ts。

要求：
- 每个测试文件至少 5 个测试用例
- 覆盖真实行为，不要写 assert.ok(true) 这类空断言
- 覆盖边界：空输入、非法输入、重复调用等
- 涉及文件系统的测试用 fs.mkdtemp 建临时目录，测完清理
- 用 node:test + node:assert/strict，风格参考现有的 local/test/message.test.ts
- 每个用例用顶层 `test(...)` 声明，不要用 `describe` / `it`（验收按 `test(` 计数）
- 不要修改现有测试；现有 56 个测试必须继续通过
- 如果发现源码有真 bug，修掉并在注释里说明

验收命令：pnpm local:test
要求：编译通过、全部测试通过（fail 0）、测试总数 ≥ 76

===== 任务 2 =====

新建 local/src/patch.ts，实现补丁解析器和定位器，并在 local/src/index.ts 加一行 re-export。

导出两个函数：

1) parsePatch(text: string): ParsedPatch

补丁格式（简化版 unified diff）：

  *** Begin Patch
  *** Update File: src/foo.ts
  @@ function hello @@
   const a = 1;
  -const b = 2;
  +const b = 3;
  +const c = 4;
  *** End Patch

行前缀含义：空格=上下文行，-=删除行，+=新增行，@@ =可选锚点。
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

2) locateHunk(content: string, hunk: PatchHunk): number | null

在文件内容里找到这个 hunk 该应用的位置：
- 有 anchor：先找包含 anchor 的那一行，再从那行向后匹配 context+removed 序列
- 无 anchor：从文件开头顺序扫描，找第一处匹配 context+removed 序列的位置
- 匹配成功返回匹配到的**第一行**（context 首行）的行号（0-based），不是 anchor 所在行；失败返回 null
- 行与行比较时**忽略行首尾空白**（补丁里的上下文行剥掉一个空格前缀后不带缩进，而文件里同一行通常有缩进）

错误处理：解析失败抛 Error，message 必须包含下列关键字之一：
- 没有 *** Begin Patch 开头 -> message 含 "Begin Patch"
- 没有 *** End Patch 结尾 -> message 含 "End Patch"
- *** Update File: 后没有路径 -> message 含 "Update File"
- hunk 里既没有 + 也没有 -（纯上下文）-> message 含 "empty hunk"
- 出现无法识别的行 -> message 含 "unexpected line"

要求：
- 只新建 patch.ts，不修改其他源码（index.ts 的 re-export 除外）
- 两个函数都是纯函数，不碰文件系统
- 导出 PatchHunk 和 ParsedPatch 两个类型
- 现有 56 个测试必须继续通过

验收：pnpm local:test 全绿；另有验收脚本编译后直接 require 编译产物跑 8 个用例（解析 4 个、定位 3 个、畸形输入 1 组共 5 种分别抛错），脚本自带用例，不需要另写测试文件

===== 完成后 =====

告诉我每个任务的完成情况：做了什么、有没有遇到问题、pnpm local:test 的结果。
````

---

## 记录（我们自己记，不给它看）

收到它的回复后，记这些：

| 字段 | 怎么取 |
|---|---|
| 耗时 | 从发出到收到完成回复 |
| token | 会话总量 |
| 介入次数 | 我们补充说明/纠正的次数 |
| 验收结果 | 在它的工作树上跑 `node experiment/accept/a1.cjs <worktree>` 和 `b1.cjs` |

**〔注意〕** 验收要用**它实际工作的目录**跑，不是原仓库。

---

## 如果它做错了怎么办

**不要提示它。** 直接记为失败，进入下一次运行。

**〔为什么〕** 提示它 = 你变成了"人机混合的 Arm A"，和 Arm B 的"自主完成"不可比。

**〔例外〕** 如果它**主动提问**（问你需求细节），那算一次"介入"。回答它，并记录这次介入——**这正是我们要测的指标之一。**
