# JLC Philia

> 本地跑 Agent，服务端只搬消息。人和 Agent 是同一类参与者，区别只有「能看到什么」和「在哪台机器上跑」。

一个可以装在你自己机器上的人机协作运行时。Agent 在工作区里直接读写文件、执行命令、记住做过的事；多个 Agent 之间可以互相委派、互相验收，而不是等人一个个指挥。

---

## 一、立场

这八条是这套东西的判据。任何一个设计问题，问它是否违反这些，违反了就要解释为什么。

| # | 立场 | 对实现的要求 |
|---|---|---|
| **1** | **人和 Agent 是同一类参与者** | 同一个参与者模型，只差 `kind`；人不是外部审批回调，Agent 也不是被调用的函数 |
| **2** | **本地厚，服务端薄** | Agent 在本地读写真实文件、执行真实命令；服务端只搬消息 |
| **3** | **没有中央调度器** | 不是「平台决定谁说话」，是每个 Agent 被唤醒后自己判断 |
| **4** | **任务变更不唤醒 Agent** | 任务板是状态，消息才是触发。想让它看任务，发消息 |
| **5** | **结构约束形状，不约束结论** | 校验动作类型、必填字段、权限；**不根据内容改判** |
| **6** | **一切留痕** | 包括「选择沉默」。没有记录的行为无法调试 |
| **7** | **资历该算不该存** | 从记忆统计算出派生值，不存表；存了就会和记忆漂移 |
| **8** | **幂等与可重入** | 同一件事重放不会变成两件 |

第 5 条是最容易做错的：一旦运行时开始「根据语气判断意图」，它就变成第二个决策者，而它比模型笨得多。

---

## 二、结构

```text
┌─ 本地（厚）──────────────────────────────────────────┐
│                                                      │
│  local/      Agent 运行时                             │
│              turn 循环 · 工具 · 上下文装配 · 压缩      │
│              任务板 · 唤醒 · 委派 · 记忆账本           │
│                                                      │
│  sandbox/    沙箱与权限（Rust）                        │
│              ACL · WFP 网络策略 · Job Object · IPC      │
│                                                      │
└──────────────────────────────────────────────────────┘
                    ↓ 只搬消息
┌─ 服务端（薄）─────────────────────────────────────────┐
│  server/     消息、账号、邮件、提醒                     │
└──────────────────────────────────────────────────────┘
                    ↓ 界面
┌─ 界面 ────────────────────────────────────────────────┐
│  src/        Vue 3 + TypeScript                       │
└──────────────────────────────────────────────────────┘
```

文件归 git 管，不归平台管。平台不复制代码，不代理文件读写。

---

## 三、快速开始

### 本地运行时（零依赖，编译后直接用 Node 跑）

```powershell
pnpm run local:build          # tsc
pnpm run local:test           # 116 个测试文件

node local/dist/src/cli.js init --name "你的名字" --id u-a
node local/dist/src/cli.js dict check
node local/dist/src/cli.js workspace add jl .
node local/dist/src/cli.js conv create q1 --actor u-a --kind human --name "项目群"
node local/dist/src/cli.js conv join q1 --actor a-easycode --kind agent
node local/dist/src/cli.js conv send q1 --actor u-a --text "@easyCode 看下架构"
node local/dist/src/cli.js conv read q1
```

`JLC_HOME` 可覆盖 `~/.jlc`，测试与多实例隔离都靠它。

### 本地守护进程（给界面用）

```powershell
node local/dist/src/cli.js serve --port 18099
```

浏览器读不了本地文件，必须经由一个进程。它同时也是「界面 → 本地运行时」的唯一通道。路径与字段名和后端一致（`/api/v1/chat/*`），所以界面不用改就能跑在本地运行时上。

**三条不能省的安全措施：**

| 措施 | 防什么 |
|---|---|
| 只绑 `127.0.0.1` | 不暴露到局域网 |
| 必须带 `Bearer <token>`，每次启动随机生成 | 其他本机进程、其他网页读你的会话 |
| 校验 `Origin` 只允许回环 | DNS rebinding |

### 界面与服务端

需要 Node.js 20.19+ 或 22.12+；服务端需要 JDK 17、Docker 和可用的 SMTP 服务。

```powershell
# 前端
pnpm install
pnpm run dev -- --host 127.0.0.1 --port=5173

# 服务端（仅绑定 127.0.0.1:3307 的 MySQL，数据在 Docker 持久卷）
docker compose -f server/compose.yaml up -d
cd server
$env:IM_AUTH_OTP_SECRET = 'replace-with-a-random-secret-of-at-least-32-characters'
./mvnw.cmd spring-boot:run
```

数据库密码保存在被 Git 忽略的 `server/mysql.env`。健康检查：`GET http://127.0.0.1:8080/actuator/health`。

停止数据库但保留数据：`docker compose -f server/compose.yaml down`。不要加 `-v`。

---

## 四、沙箱与权限

这一层不是「提醒模型别乱来」，是让系统真的拒绝。

| 手段 | 层次 |
|---|---|
| **ACL / DENY ACE** | 文件系统：谁能读、谁能写 |
| **WFP 过滤器** | 网络：出站被内核拦截，不是应用层拒绝 |
| **Job Object** | 进程：资源上限、进程树随主进程消亡 |
| **命名管道 IPC** | 两个身份之间的唯一通道，帧协议带 Win32 错误码 |
| **权限门禁** | 哈希闸 + 映像闸，不可用时按「不可信」处理（fail-closed） |

几条设计上的取舍：

- **围栏是策略，内核边界另算。** 进程内直接改文件走围栏；`run_command` 走内核级沙箱。两者必须共享同一套可写根与 deny 规则，否则会出现「沙箱挡住但补丁放行」的裂缝。
- **检查的和执行的是同一个东西。** 围栏返回规范化后的目标路径，调用方必须用它去执行，而不是用自己原来的字符串。
- **门禁失败一律按拒绝处理。** 哈希闸或映像闸不可用时不计为可信。

---

## 五、现状

诚实标注，避免误解。

### 已经能跑

| 项 | 实测 |
|---|---|
| Rust 库单测 | **1,270 个，全部通过**（生产 24,748 行 / 测试 25,365 行，42 个文件） |
| Rust 集成测试 | `no_reparse` 6 个 + `acl_mutex` 1 个 |
| TypeScript 测试 | **1,861 个通过**（116 个测试文件 / 33,193 行） |
| 破坏验证脚本 | **83 个**，全部复核通过 |
| 产物检查脚本 | **99 个** |
| `jlc serve` 本地守护进程 | 可用（会话、消息、已读、Origin 校验） |
| 设计文档 | **19 份** |

### 还没接通

| 项 | 状态 |
|---|---|
| **模型调用** | 客户端已写好（OpenAI 兼容协议、SSE 解析、重试、thinking 回传），**但运行时循环还没接上去**。目前 `decide` 由调用方注入，测试用桩 |
| **记忆** | 账本、巩固、衰减、抽取模块已写，接入运行时待续 |
| **多 Agent 协作的收益** | 尚未做对照实验。任务板、唤醒、委派都已实现，但「是否真的优于单 Agent」没有实测结论 |

**这不是「差不多完成」的状态，是地基状态。** 零件齐全，但还没装成一台能自己转的机器。

---

## 六、目录

```text
.
├─ local/          本地运行时（TypeScript，零运行时依赖）
│  ├─ src/         turn · tools · assemble · compaction · taskboard · wake · memory
│  └─ test/        116 个测试文件
├─ sandbox/        Rust：沙箱、权限、IPC
│  ├─ src/         42 个文件
│  └─ tests/       集成测试
├─ server/         Java 17 + Spring Boot：消息、账号、邮件
├─ src/            Vue 3 界面
├─ docs/           19 份设计文档
└─ .loop/          验证脚本与实现记录
```

---

## 七、文档

设计文档在 `docs/`，建议按顺序读：

| 文档 | 讲什么 |
|---|---|
| [`agent-collaboration-design.md`](docs/agent-collaboration-design.md) | 体系总纲：参与者同构、会话、工作区、权限、记忆分层 |
| [`agent-runtime-design.md`](docs/agent-runtime-design.md) | 运行时：一次 turn 的生命周期、唤醒、任务板、上下文装配 |
| [`agent-memory-design.md`](docs/agent-memory-design.md) | 记忆：账本、巩固、衰减、睡眠 |
| [`agent-a2a-design.md`](docs/agent-a2a-design.md) | 跨机协作 |
| [`permission-sandbox-design.md`](docs/permission-sandbox-design.md) | 沙箱与权限的完整设计 |
| [`permission-sandbox-fusion-design.md`](docs/permission-sandbox-fusion-design.md) | 沙箱权限的融合设计（每处标注源码出处） |
| [`tech-stack.md`](docs/tech-stack.md) | 技术选型与决策依据 |
| [`dev-loop-protocol.md`](docs/dev-loop-protocol.md) | 开发流程与验证规矩 |

沙箱部分还有：`sandbox-feasibility.md`、`sandbox-language-choice.md`、`sandbox-s1-measurements.md`。

---

## 八、验证命令

```powershell
cargo test --release --lib           # Rust 库：1,270 个
cargo test --release --test no_reparse
npm run local:test                   # TypeScript：1,861 个
npm run typecheck
npm run build
cd server; ./mvnw.cmd test
```

---

## 九、示例应用

`src/` 与 `server/` 构成一个完整可跑的应用，用来验证本地运行时上的界面链路：注册登录、工作台、消息、邮件、提醒、全局搜索、业务模块。

示例数据由 `server/src/main/resources/db/migration/V3__seed_demo_data.sql` 写入，账号见该文件。**仅用于本地体验**，部署到正式环境前应移除或停用该迁移文件并清理对应记录。

---

## 十、生产注意

- 替换示例数据库账号、密码和 `IM_AUTH_OTP_SECRET`，密钥至少 32 个字符。
- 配置真实 SMTP、HTTPS、可信前端来源和反向代理限流。
- 移除示例种子数据。
- 当前消息与邮件采用请求/响应刷新；若需要多人实时协同，可在同一会话模型上增加 WebSocket 或 SSE 推送。

第三方组件与图片来源见 [`public/assets/SOURCES.md`](public/assets/SOURCES.md)。
