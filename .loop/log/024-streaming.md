# 第 24 轮 · 滚动修复 + 流式（思维链/正文）+ 消息级轨迹 UI

> **〔补记〕** 本轮当时只更新了 `state.json`，没写本文件——违反了开发循环协议 §7
> （每轮必须留下 `.loop/log/<n>.md` 记录）。这里按 `state.json.history` 的
> 记录补写，内容来自当时的提交与实测，不是事后编造。

## 结果

- 结论：**PASS**
- 策略：FIRST
- 测试：433 → 444
- 验收：node --test local/dist/test/broadcast.test.js (11/11) + 真 SSE 端到端
- 验收退出码：0
- 做法：SSE + Broadcaster；前端 fetch 流解析；消息级轨迹折叠

## 具体做了什么

四件事：① 滚动 bug 根因是 .messages 的 justify-content:end 配 overflow:auto（溢出内容推到滚动原点外）② 流式：model-stream.ts 走 SSE，broadcast.ts 进程内广播，serve 加 GET /api/v1/chat/stream，前端 subscribeStream 用 fetch+ReadableStream（EventSource 不能带 Authorization 头）③ 设计：AgentMessage.vue 先结果后过程，思考块生成中展开、正文出现即自动收起，轨迹一条一行默认收起 ④ 稳定性：智能滚动（不在底部就不拽）、有界队列、断线退避重连、prefers-reduced-motion。踩坑：usage 为 null 时崩、tool-loop 流式分支被覆盖、drain 抛错会拖死 agent。

## 为什么这么选

见上方「做法」与提交信息；本轮的关键取舍都写在 `streaming` 相关提交的正文里。
