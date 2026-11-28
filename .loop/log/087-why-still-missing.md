# 第 87 轮 · 为什么"还是没有"：服务没重启 + 旧数据救不回

> 用户：「还是没有 怎么回事」

## ⓪ 两个原因，第一个是我的疏忽

### 原因 1：后端进程还在跑旧代码

```text
serve 进程启动于: 18:48:42
dist 修改于:      00:04:25   ← 我的改动在 5 个半小时之后
```

我改了 `local/src`、编译了 `local/dist`，但**没有重启服务**。
Node 进程加载的是启动那一刻的模块，改了文件不会热更新。

**这是我的疏忽**：前几轮我改完都会重启，这一轮漏了，
于是用户看到的一直是旧行为。

### 原因 2：`detail` 是**写入时**算好并落盘的

`meta.trace[].tools[].detail` 在消息落盘那一刻由 `buildDetail()` 生成并存进
`mirror/*/messages.ndjson`。

**已写入的消息里没有 `detail`（当时是 undefined），重启也变不出来**
—— 那是历史数据，不是代码能补的。

## ① 重启后的实测（新消息）

```text
seq=440 a-code 步骤=2
  list_tasks → detail.kind = tasks，任务数=1
  grep       → detail.kind = matches
               scanned=["docs/agent-a2a-design.md","docs/agent-collaboration-design.md", …]

seq=443 a-writer 步骤=2
  list_tasks → tasks，任务数=1

seq=444 a-code 步骤=4
  grep → matches（scanned 有 4 个）
  list → entries
  list_tasks → tasks
  read_file → lines
```

**新代码确实生效。** 用户之前看到的（seq < 440）是旧数据。

## ② 一个值得记的教训

> **「改了代码没重启」比「代码写错」更难发现** ——
> 现象和"代码没生效"完全一样，但排查方向完全不同。

我这次是先去查 `dist` 里有没有新代码（有），
再去比对进程启动时间与文件修改时间，才定位到。

**如果只检查代码，会得出"代码是对的但用户看错了"的错误结论。**

## ③ 下一步：要不要补救旧消息？

两个选择：

| 方案 | 做法 | 代价 |
|---|---|---|
| **不补** | 旧消息保持没有 detail，只有新消息有 | 零 |
| **读取时重算** | 在 serve 组装 DTO 时重新调 `buildDetail` | **做不到** —— `meta.trace` 里只存了 `digest`/`detail`，**没有原始 `value` 与 `content`** |

**〔为什么做不到〕** `buildDetail(name, value, content)` 需要工具返回的原始对象
与原始文本。落盘时只保留了摘要（`digest`）与结构化 detail，
**原始 value/content 已经丢弃**。

> 所以"读取时重算"这条路是死的。要补救只能**重新跑那些工具**，
> 但那会改变历史记录 —— 不可接受。

**结论：旧消息不补，新消息生效。**

## ④ 遗留

- **旧消息（seq < 440）看不到工具详情**：原始 value 已丢弃，无法补救。
- **服务重启这件事没有自动化**：改代码后必须手动重启。
  这是个反复出现的操作风险，值得在 `.loop/plan` 里记一笔
  （但不该在这轮改，那属于开发流程而非产品）。
- **界面上仍未人工确认**：我只验证了磁盘数据，没有在浏览器里点开看过。

## 结果

**PASS（定位并修复）**。根因是"服务没重启"+ "detail 是写入时落盘的"；
重启后新消息实测有 `tasks` 与 `scanned`；旧消息无法补救，已如实说明。
