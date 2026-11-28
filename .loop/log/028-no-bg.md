# 第 28 轮 · 去消息底色 + 思考随消息落盘

> **〔补记〕** 本轮当时只更新了 `state.json`，没写本文件——违反了开发循环协议 §7
> （每轮必须留下 `.loop/log/<n>.md` 记录）。这里按 `state.json.history` 的
> 记录补写，内容来自当时的提交与实测，不是事后编造。

## 结果

- 结论：**PASS**
- 策略：FIRST
- 测试：444 → 444
- 验收：npx vue-tsc -b (0) + vite build + 接口实测 reasoning 返回
- 验收退出码：0
- 做法：.bubble 全透明；reasoning 走 meta 落盘；null 时不显示思考块

## 具体做了什么

用户截图指出"还是有底色"。我上轮只去了思考块 background，但白卡是 .bubble 本身（background rgba(255,255,255,.91) + border + shadow + font-size:10px）。全部去掉，改用间距与抬头线分组。第二个问题：思考在完成后消失——reasoning 只在流式状态里没落盘。改为整轮累积（上限4000字）写进 meta.reasoning，serve 返回，前端优先实时增量、其次落盘值。实测 seq33 195字 / seq35 485字，刷新后可见。

## 为什么这么选

见上方「做法」与提交信息；本轮的关键取舍都写在 `no-bg` 相关提交的正文里。
