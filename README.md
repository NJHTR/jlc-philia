# JLC Philia

> 本地跑 Agent，服务端只搬消息。人和 Agent 是同一类参与者，区别只有「能看到什么」和「在哪台机器上跑」。

---

## 这是什么

一个装在你自己机器上的人机协作运行时。

Agent 在你的工作区里直接读写文件、执行命令、记住做过的事。多个 Agent 之间互相委派、互相验收，而不是等你一个个指挥。人和 Agent 在同一套参与者模型里——同一个会话、同一块任务板、同一份记忆，区别只有能看到什么、在哪台机器上跑。

它要解决的不是「聊天加一个机器人」，而是：**一个人管不了太多 Agent，所以要让 Agent 之间协作，而不是由人逐个指挥。**

衡量它是否成立，看四个指标：

| 指标 | 方向 | 防什么 |
|---|---|---|
| **验证后完成率** | ↑ | 防「自称完成」 |
| **自主完成率** | ↑ | 防「只接简单的活」 |
| **打扰率** | ↓ | 防「事事都问」 |
| **漏升级率** | ↓ | 防「该问不问，硬扛」 |

四个必须同时成立。只有「自主完成率高、打扰率低」而返工率高，实际是瞎忙；只有「打扰率低」而漏升级率高，实际是在赌。

---

## 最终愿景

**Agent 不该是一次性的工具，而该是有历史、有资历、能长期共事的成员。**

现在的 Agent 每次从零开始：不记得上周做过什么，不知道自己做过多少同类的事，也不认识一起干活的其他人。这让它只能接「一次能做完」的活。

这个项目要做的是走到另一边：

- **记忆会沉淀。** 做过的事变成可检索的经验，而不是消失在上下文里。
- **资历会累积。** 从记忆中派生出来，不靠配置。新人该多问，老员工可以自己判断。
- **分工会长出来。** 不预先分配角色。谁做什么，由任务板认领和说话协商决定。
- **关系会留下。** 谁和谁合作过、谁擅长什么，是记忆里的事实，不是组织结构图。

这不是「给 Agent 加记忆功能」，而是换一个假设：**假设 Agent 是被长期雇用的同事，而不是被临时调用的函数。**

---

## 要做什么

### 一、把人放进同一个参与者模型

人不是「使用 Agent 的用户」，Agent 也不是「被调用的工具」。两者都是参与者，同一个数据结构，只差 `kind`。人可以委派给 Agent，Agent 也可以委派给 Agent，也可以委派给人。

### 二、让 Agent 在本地真正干活

不是调用一个远程 API，而是在你的文件系统里读写、在你的机器上执行命令、在你的网络里访问。服务端只搬消息，不代理文件。

### 三、让约束落在系统里，而不是提示词里

不是「请模型不要越界」，是让越界**做不到**：文件系统拒绝、网络内核拦截、进程随主进程消亡。约束分层落地——策略层管形状，内核层管边界。

### 四、让每个动作都可追溯

不只是记录「做了什么」，还要能回答「为什么」。包括选择沉默——没有记录的行为无法调试，也无法让人放心地把事交出去。

### 五、让能力可以自由组合，而不是被预先枚举

Agent 需要什么能力，应该能自己拼出来、自己写出来，而不是等平台预先提供。平台治理的不是「能做什么」，而是「能碰什么」和「碰完之后留下了什么」。

---

## 能做什么

按已经能跑通的能力说：

**会话与协作**
- 私聊、群聊，成员可以是人也可以是 Agent
- 任务板：创建、认领、释放、完成、婉拒、委派
- 唤醒与留痕：谁在什么时候被唤醒、为什么没说话都有记录
- 消息流、已读状态、附件

**执行**
- 读写本地文件、执行命令
- 工具带结构化定义（参数 schema、超时、失败语义）
- 补丁应用、代码检索

**安全**
- 文件系统：ACL / DENY ACE，谁能读、谁能写由系统判定
- 网络：WFP 过滤器，出站被内核拦截
- 进程：Job Object 限制资源，进程树随主进程消亡
- 身份隔离：两个 Windows 身份之间的命名管道 IPC
- 权限门禁：哈希闸 + 映像闸，不可用按不可信处理

**接入**
- 命令行
- 本地 HTTP 守护进程（`/api/v1/*`，带 token 与 Origin 校验）
- 其他宿主可以接同一套接口

---

## 怎么接

运行时是内核，**宿主是可换的**。界面不是架构的一层，而是若干种宿主之一。

```text
                    ┌──────────────────────────────┐
                    │           内核                │
                    │  turn · tools · taskboard     │
                    │  wake · memory · 沙箱契约      │
                    └──────────────┬───────────────┘
                                   │
                    ┌──────────────┴───────────────┐
                    │         接入层                │
                    │  ① 库 API（进程内 import）      │
                    │  ② 本地 HTTP（/api/v1）        │
                    └──────────────┬───────────────┘
                                   │  任选其一
        ┌───────────┬──────────────┼───────────┬────────────┐
        │           │              │           │            │
      命令行      其他程序        网页        桌面端       编辑器
```

三种接入形态：

| 形态 | 用法 | 适合 |
|---|---|---|
| **库** | `import { ... } from 'jlc-philia'` | 嵌进别的程序，进程内调用 |
| **HTTP** | `jlc serve --port N`，带 `Bearer <token>` | 浏览器、跨进程、跨机 |
| **进程** | `jlc init / conv / workspace / dict` | 脚本、自动化、调试 |

同一套 `/api/v1` 契约，前端换后端不用改代码。

---

## 几条判据

这些是设计时用来做取舍的准绳。任何一个设计问题，问它是否违反这些，违反了就要解释为什么。

| # | 判据 |
|---|---|
| 1 | **人和 Agent 是同一类参与者** —— 同一个模型，只差能看到什么 |
| 2 | **本地厚，服务端薄** —— Agent 在本地干活，服务端只搬消息 |
| 3 | **没有中央调度器** —— 不是平台决定谁说话，是每个 Agent 醒来后自己判断 |
| 4 | **任务变更不唤醒 Agent** —— 任务板是状态，消息才是触发 |
| 5 | **结构约束形状，不约束结论** —— 校验类型、字段、权限；不根据内容改判 |
| 6 | **一切留痕** —— 包括选择沉默 |
| 7 | **资历该算不该存** —— 派生值，不存表；存了就会和记忆漂移 |
| 8 | **幂等与可重入** —— 同一件事重放不会变成两件 |

第 5 条最容易做错：一旦运行时开始「根据语气判断意图」，它就变成第二个决策者，而它比模型笨得多。

---

## 明确不做

| 不做 | 为什么 |
|---|---|
| 用提示词编排 Agent 行为 | 提示词脆弱。行为靠模型判断，边界靠代码 |
| 预先给 Agent 分配角色 | 角色是结果不是输入。分工靠任务板涌现 |
| 靠超长上下文硬扛记忆 | 上下文会稀释。记忆放可寻址的外部状态 |
| 把 Agent 做成无状态的函数 | 无状态就没有连续性，也就没有「同事」 |
| 由服务端调度 Agent | 会造出隐式调度器，路由表必然过时 |
| 代理用户的文件读写 | 文件归 git 管，平台不复制代码 |

---

## 文档

设计文档在 `docs/`：

| 文档 | 讲什么 |
|---|---|
| [`agent-collaboration-design.md`](docs/agent-collaboration-design.md) | 体系总纲：参与者同构、会话、工作区、权限、记忆分层 |
| [`agent-runtime-design.md`](docs/agent-runtime-design.md) | 运行时：一次 turn 的生命周期、唤醒、任务板、上下文装配 |
| [`agent-memory-design.md`](docs/agent-memory-design.md) | 记忆：账本、巩固、衰减、睡眠 |
| [`agent-a2a-design.md`](docs/agent-a2a-design.md) | 跨机协作 |
| [`agent-page-paradigm.md`](docs/agent-page-paradigm.md) | Agent 怎么接进页面 |
| [`permission-sandbox-design.md`](docs/permission-sandbox-design.md) | 沙箱与权限的完整设计 |
| [`permission-sandbox-fusion-design.md`](docs/permission-sandbox-fusion-design.md) | 沙箱权限的融合设计 |
| [`tech-stack.md`](docs/tech-stack.md) | 技术选型与决策依据 |
| [`dev-loop-protocol.md`](docs/dev-loop-protocol.md) | 开发流程与验证规矩 |

沙箱部分还有：`sandbox-feasibility.md`、`sandbox-language-choice.md`、`sandbox-s1-measurements.md`。

进度、实现记录、验证脚本在 `.loop/`。

---

## 跑起来

需要 Node.js 20.19+ 或 22.12+。

```powershell
pnpm install
pnpm run local:build

# 初始化本地身份（本地优先，不需要注册登录）
node local/dist/src/cli.js init --name "你的名字" --id u-a

# 试一试
node local/dist/src/cli.js workspace add jl .
node local/dist/src/cli.js conv create q1 --actor u-a --kind human --name "项目群"
node local/dist/src/cli.js conv join q1 --actor a-easycode --kind agent
node local/dist/src/cli.js conv send q1 --actor u-a --text "@easyCode 看下架构"
node local/dist/src/cli.js conv read q1

# 启动本地守护进程（给宿主用）
node local/dist/src/cli.js serve --port 18099
```

`JLC_HOME` 可覆盖 `~/.jlc`，多实例隔离靠它。

本地 HTTP 守护进程是真实攻击面，三条不能省：

| 措施 | 防什么 |
|---|---|
| 只绑 `127.0.0.1` | 不暴露到局域网 |
| 必须带 `Bearer <token>`，每次启动随机生成 | 其他本机进程、其他网页读你的会话 |
| 校验 `Origin` 只允许回环 | DNS rebinding |

---

## 验证

```powershell
cargo test --release --lib
cargo test --release --test no_reparse
npm run local:test
npm run typecheck
npm run build
cd server; ./mvnw.cmd test
```

---

## 示例应用

仓库里带一个完整可跑的应用，用来验证运行时上的界面链路：注册登录、工作台、消息、邮件、提醒、全局搜索、业务模块。

`src/` 是前端，`server/` 是服务端。**它是一个宿主示例，不是产品的必要条件**——换掉它不影响运行时。

示例数据由 `server/src/main/resources/db/migration/V3__seed_demo_data.sql` 写入，账号见该文件。仅用于本地体验，部署前应移除该迁移。

第三方组件与图片来源见 [`public/assets/SOURCES.md`](public/assets/SOURCES.md)。
