# 第 30 轮 · 钉住流式事件协议（turn ⊃ step 两级）

> **〔补记〕** 本轮当时只更新了 `state.json`，没写本文件——违反了开发循环协议 §7
> （每轮必须留下 `.loop/log/<n>.md` 记录）。这里按 `state.json.history` 的
> 记录补写，内容来自当时的提交与实测，不是事后编造。

## 结果

- 结论：**PASS**
- 策略：FIRST
- 测试：444 → 447
- 验收：node --test local/dist/test/tool-loop.test.js (21/21)
- 验收退出码：0
- 做法：turn_start 移出循环；step_start 移到分支外；协议测试断言次数与顺序

## 具体做了什么

用户问 turn_start 写循环里是 bug 还是深意。查 git 得三条证据说明是 bug：turnId 兜底成 String(step)、我报告里写了 turn_start:2 却没觉得不对、当时没有断言次数的测试。根因是 turn 一词在文档（整轮发言周期）与代码（一次模型调用）里含义不同，我把文档的两级（turn ⊃ step）拍平成了单级。补三条协议测试；顺带修 step_start 只在流式分支发的不一致（注入桩时不发，导致测试与生产序列不同）。还原 bug 后 2 条测试立刻挂。

## 为什么这么选

见上方「做法」与提交信息；本轮的关键取舍都写在 `protocol-test` 相关提交的正文里。
