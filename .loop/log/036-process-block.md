# 第 36 轮 · 过程块照 DSH 复刻

> **〔补记〕** 本轮当时只更新了 `state.json`，没写本文件——违反了开发循环协议 §7
> （每轮必须留下 `.loop/log/<n>.md` 记录）。这里按 `state.json.history` 的
> 记录补写，内容来自当时的提交与实测，不是事后编造。

## 结果

- 结论：**PASS**
- 策略：FIRST
- 测试：448 → 469
- 验收：node --test local/dist/test/process.test.js (21/21)
- 验收退出码：0
- 做法：activityOf 归类表照抄 DSH；summarizeProcess 按次数降序；交互规则：生成中展开、结束后收起、手动优先

## 具体做了什么

读了 DSH 真实源码：reasoning-text.ts / process-activity.ts / process-groups.ts。复刻三点：① 思考与工具合成一个过程块，正文在块外（DSH 原文 "reasoning joins the step run, a reply stands outside it"）② 摘要按活动类别计数、次数降序（搜索 3 · 读取 2），不是列工具名 ③ 实时详情按 key 优先级只取一项、截 160 字素。另加两处细节：Intl.Segmenter 按字素截断（按码元切会坏 emoji）、剥 <signature> 包装。删掉死字段 process.reasoningChars（一直硬编码 0，还误伤"不含 reasoning"断言）。

## 为什么这么选

见上方「做法」与提交信息；本轮的关键取舍都写在 `process-block` 相关提交的正文里。
