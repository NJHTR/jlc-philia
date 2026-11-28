# 第 29 轮 · 思考链反复出现又消失（三个抖动源）

> **〔补记〕** 本轮当时只更新了 `state.json`，没写本文件——违反了开发循环协议 §7
> （每轮必须留下 `.loop/log/<n>.md` 记录）。这里按 `state.json.history` 的
> 记录补写，内容来自当时的提交与实测，不是事后编造。

## 结果

- 结论：**PASS**
- 策略：FIRST
- 测试：444 → 444
- 验收：SSE 实测 turn_start 次数 = 1 + vue-tsc 0
- 验收退出码：0
- 做法：turn_start 整轮一次；step_start 不清状态；ghost 原子替换；思考只在流结束后收起

## 具体做了什么

用户反馈思考内容出来→消失→又出来。三个源：① turn_start 在 for 循环内发布，每步都发，前端每步重置累积状态（主因）② turn_end 先清 ghost 再取数据，中间有空档 ③ 正文一出现就收起思考，高度突变且只收一次不一致。修法：turn_start 移出循环只发一次 + 新增 step_start 不清累积；turn_end 先取数据 finally 清 ghost；去掉 content 监听，改为流结束后才收起。实测事件序列 turn_start→step_start→step_start→turn_end，turn_start 仅 1 次。

## 为什么这么选

见上方「做法」与提交信息；本轮的关键取舍都写在 `flicker-fix` 相关提交的正文里。
