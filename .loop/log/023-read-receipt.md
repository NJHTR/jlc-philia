# 第 23 轮 · 已读回执 + @提及唤醒（用户试用时发现的两个 bug）

> **〔补记〕** 本轮当时只更新了 `state.json`，没写本文件——违反了开发循环协议 §7
> （每轮必须留下 `.loop/log/<n>.md` 记录）。这里按 `state.json.history` 的
> 记录补写，内容来自当时的提交与实测，不是事后编造。

## 结果

- 结论：**PASS**
- 策略：FIRST
- 测试：426 → 432
- 验收：node --test local/dist/test/read-receipt.test.js (6/6)
- 验收退出码：0
- 做法：路由层解析 mentions；回执层在 runOne 里写游标，两条判断：沉默算已读、装配失败不算

## 具体做了什么

用户试用时发现"没人管我"。查日志发现 wakes.ndjson 都不存在——agent 从没被唤醒过。两个 bug：① serve.ts 没解析 @提及，mentions 永远空，群聊里谁都不醒 ② agent 从不写 lastReadSeq，界面永远显示"已读 0/2"。修法：extractMentions 从文本认出 @actorId（带边界判断）；worker 每轮装配成功后 markRead（沉默也算读、装配失败不算读）。实测：@a-code 后唤醒并回复，游标 a-code=11。

## 为什么这么选

见上方「做法」与提交信息；本轮的关键取舍都写在 `read-receipt` 相关提交的正文里。
