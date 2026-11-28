# 第 58 轮 · 「人可随时叫停」接通界面

> 计划见 [`.loop/plan-freedom-memory.md`](../plan-freedom-memory.md)。

## ⓪ 为什么做这一轮

协作 §18.2 把这条列为「退化闲聊」风险的**唯一对策之一**：

> | 退化闲聊 | 多 LLM 互相客气、无限寒暄 | Tier1 注意力过滤 + 性格与示范 + **人可随时叫停** |

第 43 轮就实现了 `PeerBus.pause()/resume()`，**还有 4 条测试**。
但**没有任何入口调用它** —— 能力存在，人够不到，等于没有。

## ① 做了什么

### 服务端：`GET|POST /api/v1/peers/pause`

- `GET` → `{ paused }`
- `POST { paused: true|false }` → 返回**服务端实际状态**（不是回显请求）
- 没有 `peerBus` 时返回 **503 `PEERS_DISABLED`** —— 单机模式不该假装有开关

### 一个必须修的死锁：两个 PeerBus 实例

`serve` 里原本自己 `new PeerBus()`：

```ts
const peerBus = new PeerBus();   // ← 和 worker 手里那个不是同一个
```

而 worker 是通过 `worker.attachPeerBus(bus)` 拿到**调用方**传入的那个实例。
两个实例意味着：**worker 通知的永远不是 serve 在监听的那个** ——
功能看起来存在，实际什么都没发生。

修法：`ServeOptions` 加 `peerBus?: PeerBus`，优先用传入的；
`run-demo.cjs` 里把同一个实例同时给 workers 和 serve。

> **〔为什么这个 bug 特别危险〕它不报错、不崩溃，只是安静地不生效。**
> 而且第 43 轮我"实测通过"了 agent 对话——那是因为当时 serve 内部
> 那个实例也在 attach，恰好自洽。一旦要外部控制开关，就必须是同一个。

### 前端：标题栏的「叫停」按钮

```text
[记忆]  [叫停]     ← 平时灰
[记忆]  [已叫停]   ← 暂停后变红加粗
```

**〔为什么放在标题栏而不是设置里〕** 它是**应急开关**——
发现 agent 互相刷屏时要能立刻按到。藏进设置里等于没有。

**〔为什么只关"agent 之间的自动传播"〕** 人自己说话当然还要能唤醒它们。
这两件事不该一起关。

**`peersPaused` 用 `boolean | null`**：`null` = 还没读到，
界面不显示按钮而不是假装"没暂停"。

## ② 可执行验收

```text
node --test local/dist/test/peers-pause.test.js  → 4/4
node --test local/dist/test/*.test.js            → 736 tests / 735 pass / 0 fail
npx vue-tsc -b                                    → 0 错误
npx vite build                                    → 1.10s
```

真实服务实测：

```text
GET  status=200 paused=false
POST paused=true → {"paused":true}
再 GET → {"paused":true}     ← 状态真的持久
已恢复
```

## ③ 破坏验证

```text
端点不真的调 peerBus.pause()      → not ok 2、3 挂
serve 内部忽略传入的 peerBus        → not ok 2、3 挂
→ 2 条失败，恢复后全绿
```

## ④ 遗留

- **暂停状态不持久化**：进程重启就恢复成"未暂停"。
  〔为什么先不做〕它是应急开关，重启后默认"允许 agent 对话"是合理的默认；
  持久化反而会让重启后仍然沉默却没人知道原因。
- **暂停是全实例级的**，不是 per-conversation。文档没说粒度，
  当前粒度对应"整个 agent 群体"——够用，但如果将来要按会话关，得改。
- **前端没有显示"暂停期间丢了多少次传播"**：被暂停时 `publish` 直接返回
  `PAUSED`，没有计数。人不知道自己错过了什么。

## 结果

**PASS**。736 tests / 735 pass / 0 fail；
「人可随时叫停」从内部能力变成可用的界面开关；
发现并修复一个**安静失效**的双实例 bug。
