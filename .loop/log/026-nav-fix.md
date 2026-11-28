# 第 26 轮 · 侧边导航高亮停在错误槽位

> **〔补记〕** 本轮当时只更新了 `state.json`，没写本文件——违反了开发循环协议 §7
> （每轮必须留下 `.loop/log/<n>.md` 记录）。这里按 `state.json.history` 的
> 记录补写，内容来自当时的提交与实测，不是事后编造。

## 结果

- 结论：**PASS**
- 策略：FIRST
- 测试：444 → 444
- 验收：npx vue-tsc -b (0 错误) + npx vite build
- 验收退出码：0
- 做法：setTabs 用 items.map 生成；indexByName 用 Object.fromEntries(items.map)

## 具体做了什么

用户反馈切到工作台但高亮停在消息。根因：setTabs 里写死 3 个 tab 槽位（邮件还在时的遗留），删掉邮件后变成 3 槽 2 项，指示器位置全错。修法：槽位数量改为 items.map 派生；indexByName 也从 items 派生（手写表会与 items 漂移，正是漏掉下标的原因）。

## 为什么这么选

见上方「做法」与提交信息；本轮的关键取舍都写在 `nav-fix` 相关提交的正文里。
