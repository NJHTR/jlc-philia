# 渲染设计 · 研究笔记（写设计前的证据）

> 这份笔记只记**可核对的事实**：四家参考实现怎么做的、jl 现在有什么。
> 设计文档（`docs/render-design.md`）引用这份笔记的结论。

---

## 1. 四个参考实现的实际做法

### 1.1 Codex（Rust TUI）——**最完整的参考**

依赖（`codex-rs/tui/Cargo.toml:80,115,116`）：

```toml
pulldown-cmark = { workspace = true }     # 0.10, default-features = false
syntect = "5"                              # 语法高亮
two-face = { version = "0.5", ... }        # syntect 的主题
```

**它没有自己写 markdown 解析器，用的是成熟 crate。**

处理的元素（`codex-rs/tui/src/markdown_render.rs`，`Tag::` / `Event::` 全集）：

| 已处理 | 说明 |
|---|---|
| `Heading { level }` | 按级别变字号 |
| `Paragraph` | |
| `Strong` / `Emphasis` / `Strikethrough` | 内联样式 |
| `Code`（行内） | |
| `CodeBlock(kind)` | 带语言标记 → syntect 高亮 |
| `List(start)` / `Item` / `TaskListMarker` | 有序/无序/任务列表 |
| `BlockQuote` | |
| `Link { dest_url }` | 记为可点击目标 |
| `Table(alignments)` / `TableHead` / `TableRow` / `TableCell` | **完整表格含对齐** |
| `Rule` | 分隔线 |
| `HardBreak` / `SoftBreak` | |
| `Html` / `InlineHtml` / `HtmlBlock` | **当纯文本输出，不执行** |

**刻意忽略的：**

```rust
| Tag::FootnoteDefinition(_)
| Tag::Image { .. }
| Tag::MetadataBlock(_) => {}          // 空实现
...
Event::FootnoteReference(_) => {}        // 忽略
```

**两个结论值得抄：**

1. **表格做全了**（含 `Alignment`），说明表格不是"可选"，是基本盘。
2. **图片被忽略**——因为终端显示不了图片。**这是环境约束，不是设计判断。**
   我们是网页，这条**不能照搬**。
3. **HTML 当纯文本**——最保守的安全策略。网页里不能这么做（会丢掉可读性），
   但可以借鉴"**默认不执行**"的态度。

### 1.2 Claude Code（TUI/CLI）

- 终端输出，无 DOM，渲染靠 ANSI。
- `CLAUDE.md` / `MEMORY.md` 是 markdown 文件，但**由人读**，不是程序渲染。

### 1.3 EasyCode（Rust CLI/TUI）

`easycode-rs/config/src/tui_rendering.rs` —— 同样是终端渲染配置，无 Web 层。

### 1.4 DSH（Electron + Web renderer）

从 `app.asar` 里提取的文件清单看，**自有文件只有壳层**：

```text
/lib/main.js                       主进程
/renderer/welcome.html            欢迎页
/renderer/mandatory-update.html   更新弹窗
/renderer/policy-login-loading.html
```

**对话渲染不在 asar 里** —— 说明它在服务端（`dsh` 后端下发内容）。
从打包产物无法提取，**这一点必须如实标注：dsh 的渲染实现我没读到。**

---

## 2. jl 的现状（基线）

```json
// package.json
"dependencies": { "vue": "^3.5.0", "vue-router": "^4.5.1" }
"devDependencies": { "@types/node", "@vitejs/plugin-vue", "typescript", "vite", "vue-tsc" }
```

**零渲染依赖。**

### 2.1 消息正文：纯文本插值

```vue
<!-- MessagesView.vue:638 -->
<div class="msg-text">{{ message.content }}</div>
```

审计结果：

```text
v-html 使用处：0
sanitizer：0
markdown 渲染器：0（"markdown" 只出现在后端提示词里）
```

**后果**：agent 说的 `**粗体**`、`` `未实测` ``、``` ```代码``` ``` 都会**原样显示符号**。

### 2.2 工具输出：五种结构化 detail

第 86 轮后的现状（`local/src/agent-activity.ts`）：

| kind | 来源 | 上限 |
|---|---|---|
| `matches` | grep（含 `scanned` 文件名） | 60 条 |
| `lines` | read_file | 120 行 |
| `entries` | list | 60 项 |
| `tasks` | list_tasks | 30 个 |
| `text` | 兜底（含格式化 JSON） | 2000 字符 |

**没有代码高亮**：`detail-text` 用了 `ui-monospace` 但无着色。

### 2.3 附件：后端有，前端断链

- 后端：`message.ts` 有 `refs?: MessageRef[]`、`attachmentDir()`、`addAttachment()`、`verifyAttachment()`
- 文档：协作 §13.2「attachment/<sha256>-<name> 内容寻址附件」已实现（P1 ✅）
- **前端**：`ChatMessage` 类型**没有** `attachments` 字段；`serve.ts` **不返回** `attachments`

**结论：附件能力存在，但界面上完全看不到。**

### 2.4 引用：做了

`replyToSeq`（第 38 轮）+ 引用块 + 点击跳转。这是目前唯一完整的"结构化渲染"。

---

## 3. 安全：这是最危险的一条

### 3.1 威胁模型（本项目的特殊性）

**我们的 agent 会读取工作区文件。** 如果它把文件内容贴进回答：

```text
文件里有人写了 <img src=x onerror="fetch('/api/v1/...')">
→ agent 读进上下文 → 贴进回答 → 如果渲染层执行 HTML → XSS
```

**这不是假想**：仓库里任何一个被读的文件（包括第三方依赖的 README）都可能带这种内容。

### 3.2 三条必须守住的线

| 线 | 内容 |
|---|---|
| **不执行任何 HTML** | 只渲染我们自己生成的元素，不透传 `<script>` / `onerror` / `javascript:` |
| **URL 白名单** | 只允许 `http(s):` / `mailto:` / 站内相对路径；禁止 `javascript:` / `data:`（`data:` 仅限已知图片 MIME） |
| **外部资源不发请求** | markdown 里的外部图片**不自动加载**（否则等于把用户 IP 泄露给对方） |

**第三条特别重要**：`![](https://evil.com/x.png)` 一旦自动加载，
就向第三方泄露了"用户在什么时候看了什么"。这属于**隐私泄露**，不只是性能问题。

---

## 4. 性能

### 4.1 流式的特殊性

一轮回答可能 4–6 秒、每秒几十个 SSE 增量。
**如果每次增量都重新解析整个 markdown**：O(n²)。

### 4.2 量级估算

| 项 | 量级 |
|---|---|
| 单条消息长度 | 200–3000 字符（实测 `文本长=169`、`244`） |
| 一轮条数 | 1–5 条（burst 拆分） |
| 会话消息数 | 420+（demo） |
| SSE 增量频率 | 未测（估计 20–50 次/秒） |

**结论：单条消息不长，但条数多 + 增量频繁。**
必须避免"每条消息每次渲染都重新解析"，以及"每个增量都全量重解析"。

---

## 5. 需要设计决策的清单（本文档要回答的）

1. 用不用第三方库？用哪个？（codex 用 pulldown-cmark + syntect，是成熟路径）
2. 覆盖到哪个程度？（codex 已给出参照：全部 Tag 除 Footnote/Image/Metadata）
3. 图片怎么处理？（codex 忽略，但我们是网页，需要决策）
4. HTML 怎么处理？（codex 当纯文本；网页需要更细的策略）
5. 安全用什么机制？（白名单渲染 vs sanitize vs 沙箱）
6. 流式怎么增量？（全量重解析 vs 分块 vs 冻结）
7. 附件怎么打通？（DTO + 端点 + 渲染）
8. JSON 怎么展示？（折叠、高亮、大对象截断）
9. 内部引用（`docs/README.md:36`）怎么变成可点击？
10. 未知语法 / 超大内容 / 坏数据怎么降级？
11. 新类型（未来工具）怎么接入而不改渲染层？
