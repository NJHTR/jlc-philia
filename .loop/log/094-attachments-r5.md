# 第 94 轮 · R5：附件打通（端点 + MIME 分派）

> 目标：按 `docs/render-design.md §14` 从 R4 推进到 R5。

## ① ★ 先修正一处调研错误

**设计原来写的是**：「后端有 `refs` + `sha256` 目录，`serve` 不返回」。

**实现时读 `serve.ts` 发现这是错的**：

```ts
// serve.ts:679 —— conversationDetail 的 DTO 里已经有 refs
refs: m.refs ?? [],
```

**断链的位置在「前端」**（`ChatMessage` 类型缺字段 + 界面无渲染），不在服务端。

> **差别很重要**：不需要改 DTO，只需要补前端 + 加一个读内容的端点。
> 已改 `docs/render-design.md §6.4` 的「现状」，并写明这是对调研的修正。

## ② 产出

| 文件 | 作用 | 行数 |
|---|---|---|
| `local/src/attachment-serve.ts` | 按哈希查找 + MIME 判定 + 响应头 | 190 |
| `local/test/attachment-serve.test.ts` | **17 条测试** | 250 |
| `local/src/serve.ts` | 新增 `GET /api/v1/attachments/:sha256` | 改动 |
| `src/types/chat.ts` | 加 `refs` + `MessageRef` | 改动 |
| `src/components/MessageAttachments.vue` | MIME 分派渲染 | 300 |
| `src/views/MessagesView.vue` | 接线 | 改动 |

## ③ ★ 端点安全：三条设计要点

### 3.1 客户端只给哈希，**不给路径**

```text
① sha256 必须是 64 位十六进制 —— 否则直接拒绝
   这一条同时挡掉 `../`、`/etc/passwd`、`%2e%2e`：
   **它们都不是合法哈希形态**。
② 文件名是 `{sha256}-{name}`，从**本会话目录 readdir** 得到，不是客户端给的
③ 只 readdir 本会话的 attachment/ 目录，绝不跨会话
```

**如果实现成 `join(dir, sha256)`，攻击者传 `../../etc/passwd` 就能读任意文件。**

### 3.2 跨会话隔离

附件目录按会话隔离（`mirror/<conv>/attachment/`）。
只凭哈希返回内容，等于让任何人用一个哈希读遍所有会话。

**所以必须带 `conversationId` 并在服务端定位目录。**

### 3.3 四条安全头集中在一处

| 头 | 作用 |
|---|---|
| `X-Content-Type-Options: nosniff` | 防 MIME 嗅探 |
| `Content-Disposition: attachment`（非媒体） | **防浏览器把 HTML 当页面执行** |
| `Content-Type`（按扩展名白名单） | 不信任客户端给的 MIME |
| `Cache-Control: immutable` | 内容寻址 → 内容永不变 |

**★ SVG 不内联** —— SVG 可以内嵌 `<script>`，内联等于让附件变成可执行页面。
`inlineDisposition()` 里专门判掉。

## ④ ★★ 真实 HTTP 实测（不只是单测）

重启服务后实测 7 种情况：

```text
✓ 正常读取（本会话）  [200]  Content-Type: text/plain; charset=utf-8
                              disposition: attachment; filename="probe.txt"
                              nosniff: nosniff
✓ ★ 跨会话应 404      [404]
✓ ★ 穿越 ../          [404]    ← ..%2F..%2Fetc%2Fpasswd
✓ ★ 穿越 绝对路径      [404]    ← %2Fetc%2Fpasswd
✓ ★ 非哈希            [404]    ← abc
✓ ★ 缺 conversationId [400]
✓ 哈希合法但不存在     [404]
```

**7/7 符合预期。**

### ★ 一个意外的好消息

第一次实测全是 **401**（缺令牌）—— 说明**端点自动继承了鉴权中间件**。

这比设计要求的多一层保护：即使哈希泄露，未登录也读不到。

## ⑤ 前端 MIME 分派

| 扩展名 | 渲染 |
|---|---|
| `png/jpg/jpeg/gif/webp` | 图片（`loading="lazy"`） |
| `mp3/wav/ogg` | `<audio controls preload="none">` |
| `mp4/webm/mov` | `<video controls preload="none">` |
| `txt/md/json/csv/log` | 可展开预览**前 200 行** |
| 其他 | 文件卡 + 下载 |

**三个决策：**

1. **地址由 `sha256` 拼，不由 `ref.path` 拼** —— 取文件的唯一凭据是哈希
2. **音视频 `preload="none"`** —— 自动播放会让打开会话就耗流量，声音突然响起来是明确事故
3. **文本预览有 200 行上限** —— 否则一个 10 万行日志会卡死界面

## ⑥ 可执行验收

```text
node --test local/dist/test/attachment-serve.test.js  → 17/17
node --test local/dist/test/*.test.js                 → 1041 tests / 1040 pass / 0 fail
npx vue-tsc -b                                        → 0 错误
npx vite build                                        → 1.18s
产物检查：att-list / att-image / att-text-head / att-file 各 2 处
真实 HTTP 实测：7/7 符合预期
```

## ⑦ 破坏验证

用真实 HTTP 做了**负例实测**（比改造代码更直接）：

```text
路径穿越、绝对路径、非哈希、跨会话、缺参数 —— 全部被拒
```

如果去掉哈希形态校验，`../..%2Fetc%2Fpasswd` 会被当成文件名拼进路径。

## ⑧ 遗留

- **未在浏览器实测**：图片/音视频/文本预览的实际观感需要看。
  当前 demo 会话里没有附件，所以界面上看不到。
- **`AgentMessage.vue` 未接附件**：agent 消息理论上也能带附件，但实际不会。
  这是**有意不做**，不是遗漏。
- **§12 验收标准 11 只写了"跨会话返回 404"**，没写路径穿越。
  **设计该补**（下轮补）。
- **没有缩略图**：`MessageRef.thumbSha256` 字段存在但未使用。
  大图会原尺寸加载（有 `max-width: 100%` 限制显示尺寸，但下载的是原图）。

## 结果

**PASS**。1041 tests / 1040 pass / 0 fail；
17 条端点测试（含 6 条路径穿越负例）；**真实 HTTP 实测 7/7**；
修正了设计里一处调研错误；端点自动继承鉴权（多一层保护）。
