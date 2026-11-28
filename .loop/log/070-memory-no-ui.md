# 第 70 轮 · 删掉记忆面板：记忆的界面是文件

> 计划见 [`.loop/plan-freedom-memory.md`](../plan-freedom-memory.md)。

## ⓪ 用户的判断

> 「我在 dsh/codex/claudecode/easyCode 实际使用的时候确实没看到有类似的地方，
> 我们是不是要看看有没有必要存在」
> 「记忆是文件，待审是一个单独的视图 —— 两者都不该挂在会话旁边」
> 「待审可以像是一个工具，agent 有什么问题可以选择发消息给我，
> 也可以选择发邮件给我，也可以选择发审批给我，而不是弄一个面板」

**三条都对。** 我按第一条和第二条做了删除；第三条留给下一步。

## ① 依据

### 四个参考产品没有一个给记忆做界面

协作 §12.1 的核对表：

| 项目 | 记忆正文 |
|---|---|
| Claude Code | **文件**（`CLAUDE.md` / `MEMORY.md`，200 行索引） |
| Codex | SQLite `memories` |
| EasyCode | SQLite + 文件视图 |
| DSH | storage domain（`json` 或 `sqlite`） |

### 我们自己的选择也是文件

§12.2：

> | 域 | 介质 | 触发升级的条件 |
> | 记忆 | **文件**（`MEMORY.md` 索引 + 详情文件） | 按 `status`/`expires_at` 批量扫超过几千条时 |

### 关键那句：人能通读是"短"的副产品

§13.3：

> **〔为什么必须有这条上限〕** 因为它是**唯一自动进上下文**的东西。
> 上限让它保持"**人能通读**"，这正是 Claude Code 能不用数据库的原因。

**结构是：记忆 → 自动进 agent 上下文 → 所以必须短 → 短到人能通读。**

> **"人能通读"不是"要给人一个界面"。**

## ② 删了什么

| 删除 | 保留 |
|---|---|
| `src/components/MemoryPanel.vue` | `GET /api/v1/agents/:id/memory`（审计 / CLI） |
| `src/api/memory.ts` | `MEMORY.md` + 详情文件（**这就是界面**） |
| `src/types/memory.ts` | 轨迹（对话旁边，位置是对的） |
| `MessagesView` 里的按钮与状态 | 记忆的一切后端能力 |
| `.memory-entry` / `.memory-panel` 样式 | |

## ③ ★ 破坏验证暴露了测试太弱（我自己又抓到一次）

第一次做破坏验证：把 `<button class="memory-entry">记忆</button>` 加回视图。

```text
结果：测试没挂。
```

**为什么**：我的测试只查了 `MemoryPanel` / `memoryOpen` / `memoryData` 这些
**已删掉的状态名**，没查"按钮本身"。

> **一个只查"旧名字还在不在"的测试，挡不住"换一种写法重新加回来"。**

修法：同时查组件名、状态名、**CSS 类名**、以及**赤裸的"记忆"二字**。

重做破坏验证：

```text
把记忆按钮加回视图  → not ok 3 挂
关掉审计接口        → not ok 5 挂
```

**这次都抓到了。**

## ④ 可执行验收

```text
node --test local/dist/test/memory-no-ui.test.js  → 7/7
node --test local/dist/test/*.test.js             → 829 tests / 828 pass / 0 fail
npx vue-tsc -b                                    → 0 错误
npx vite build                                    → 1.13s
```

**七条断言：**

```text
① MemoryPanel.vue 已删除
② 前端 memory api/type 已删除（不留死代码）
③ 会话视图里没有任何记忆界面痕迹（含 CSS 类名与"记忆"二字）
④ 样式表里没有记忆入口样式
⑤ ★ GET /api/v1/agents/:id/memory 仍然存在（审计与 CLI 用）
⑥ ★ MEMORY.md 存在、≤200 行、能通读
⑦ ★ 详情文件是 markdown（不是 JSON blob）
```

## ⑤ 实测

```text
审计接口：HTTP 200 | 记忆 5 条 | 生效 1

MEMORY.md（真实内容）：
  # Memory Index

  - [relation:preference:发函先问](person/发函先问.md) — 对外发函前必须先列出缺少的要件清单再问人，不要先起草稿
  - [semantic:self:在同一轮里对-grep-连续失败-3-次…](self/…) — 在同一轮里对 `grep` 连续失败 3 次…
  - [semantic:self:处理-seq-347-这条消息时…](self/…) — 处理 seq 347 这条消息时（耗时约 60 秒），u-1 在期间又插了一句…
```

**这就是"记忆的界面"：一屏能通读的 markdown，用编辑器打开就能看。**

（顺带一个坑：PowerShell 显示中文是乱码，但文件本身是合法 UTF-8。
我第一次看到乱码时以为是编码坏了，实际是控制台的问题。）

## ⑥ 遗留

- **"待审"的交互没了。** 现在 `CANDIDATE` 只能靠路径②（独立复现 N=3）晋升，
  或者用 CLI。文档说路径②不依赖人，所以**可行**，但人失去了路径①。
- **下一步（用户已指定方向，尚未实现）**：把"请人确认"做成 **agent 的一个动作** ——
  它可以发消息、发邮件、发审批，而不是系统给它开面板。
  依据：协作 §9.7「晨会与日报」——"这条等你拍板" + "你只需回一个字"；
  以及 §8.3 的原则：「插话就是发一条消息，不要建原语」。
  **同一条原则适用于"请人确认"。**
- 记忆 API 的 `memoryOverview` / `MemoryView` 还在服务端，供审计与 CLI。
  它没有前端消费者了——**这是刻意的**。

## 结果

**PASS**。829 tests / 828 pass / 0 fail；
记忆界面已删（四个参考产品都没有，文档也说它是文件）；
审计接口保留；测试钉住"界面不许回来"；
破坏验证抓到我自己的测试缺口一次。
