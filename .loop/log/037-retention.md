# 第 37 轮 · Retention 分级：重要步骤不折叠

> **〔补记〕** 本轮当时只更新了 `state.json`，没写本文件——违反了开发循环协议 §7
> （每轮必须留下 `.loop/log/<n>.md` 记录）。这里按 `state.json.history` 的
> 记录补写，内容来自当时的提交与实测，不是事后编造。

## 结果

- 结论：**PASS**
- 策略：FIRST
- 测试：469 → 474
- 验收：node --test local/dist/test/process.test.js (26/26)
- 验收退出码：0
- 做法：BUDGET_PRIORITY 枚举替代数值；evictionRank 用 indexOf；UI Required 独立显示

## 具体做了什么

读 EasyCode guardian-context/src/enforcement.rs：BudgetPriority 枚举 + Retention 三态，Ord 升序（越靠前越先驱逐），"老的先走"只在同档位内生效。我们原来用数值 priority（越大越重要），方向相反易错，改成枚举。UI 上新增 retentionOfTool：有副作用的工具（改文件/任务板动作/问人）标 Required 不进折叠块，直接显示带「必看」标记；命令归 Commentary 折叠但摘要标出；读取类折叠。实测分类全部正确。

## 为什么这么选

见上方「做法」与提交信息；本轮的关键取舍都写在 `retention` 相关提交的正文里。
