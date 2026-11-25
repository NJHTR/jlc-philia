# 广建协同

广东建设工程监理有限公司协同办公平台。前端使用 Vue 3、TypeScript、Vite 和 GooseHyperGlass 液态玻璃组件，后端使用 Java 17、Spring Boot、MyBatis、Flyway 与 MySQL 8。

## 功能概览

- 邮箱验证码注册、密码登录、服务端会话与退出登录
- 访客可浏览工作台静态入口，消息、邮件和业务模块要求登录
- 工作台：待办处理、重点项目、公告、最近访问与实时未读汇总
- 消息：会话列表、消息详情、私聊/群聊创建、发送消息与已读处理
- 邮件：目录、列表、正文、星标、删除/恢复、写信、回复与转发
- 全局搜索：会话、消息、邮件、项目、资料和联系人，结果可直接跳转
- 提醒中心：未读数量、单条已读、全部已读与目标页面跳转
- 业务模块：数据驱动的统计与条目列表
- 液态玻璃导航、动态视频背景、桌面/平板/窄屏响应式布局

## 本地运行

### 前端

需要 Node.js 20.19+ 或 22.12+：

```powershell
pnpm install
pnpm run dev -- --host 127.0.0.1 --port=5173
```

浏览器打开 `http://127.0.0.1:5173/`。Vite 会把 `/api` 代理到 `http://localhost:8080`，可通过 `VITE_API_TARGET` 覆盖。

### 本地运行时（`local/`）

零依赖，编译后直接用 Node 跑：

```powershell
pnpm run local:build        # tsc
pnpm run local:test         # 56 个测试
node local/dist/src/cli.js init --name "你的名字"
node local/dist/src/cli.js serve --port 18099
```

技术选型与决策依据见 [`docs/tech-stack.md`](docs/tech-stack.md)。

### Java 服务

需要 JDK 17、Docker 和可用的 SMTP 服务。`server/compose.yaml` 会启动一套仅绑定本机 `127.0.0.1:3307` 的 MySQL 8 服务，数据保存在 Docker 持久卷 `jl-im-mysql-data`，不影响本机其他 MySQL 实例。首次后端启动时由 Flyway 建表。数据库密码保存在被 Git 忽略的 `server/mysql.env` 和 `server/.env`，SMTP 配置继续使用 `server/.env` 中从原项目迁入的真实配置。

```powershell
docker compose -f server/compose.yaml up -d
cd server
$env:IM_AUTH_OTP_SECRET = 'replace-with-a-random-secret-of-at-least-32-characters'
./mvnw.cmd spring-boot:run
```

停止数据库容器但保留数据：`docker compose -f server/compose.yaml down`。不要加 `-v`，否则会删除持久数据库卷。

注册验证码通过原项目配置的 SMTP 邮箱发送。`server/.env` 会从原项目 `.env` 中只复制 `SMTP_HOST`、`SMTP_PORT`、`SMTP_AUTH`、`SMTP_SSL`、`SMTP_STARTTLS`、`SENDER_EMAIL` 和 `SENDER_PASS`；不复制 Keycloak 等无关密钥。若要更换邮箱，可用 `SMTP_USERNAME`、`SMTP_PASSWORD`、`SMTP_FROM` 覆盖原变量。

健康检查：`GET http://127.0.0.1:8080/actuator/health`。

### 演示账号

`V3__seed_demo_data.sql` 会为本地环境写入演示用户、项目、消息、邮件、提醒和模块数据。所有演示账号密码均为 `Demo@12345`：

| 账号 | 姓名 |
| --- | --- |
| `lin@guangjian.local` | 林晓 |
| `zhou@guangjian.local` | 周明远 |
| `chen@guangjian.local` | 陈思远 |
| `xu@guangjian.local` | 许清 |
| `pm@guangjian.local` | 项目管理组 |
| `system@guangjian.local` | 系统通知 |

演示数据仅用于体验，不包含真实企业数据。部署到正式环境前应移除或停用该迁移文件，并清理对应记录。

## 认证与访问控制

- 认证接口位于 `/api/v1/auth`：申请验证码、验证验证码、注册、登录、当前用户和退出登录。
- 浏览器只持有短期不透明会话令牌；MySQL 只保存令牌 SHA-256 摘要。
- 密码使用 BCrypt 摘要存储，不保存明文。
- 注册验证码以 HMAC 摘要存储，并限制重发间隔、IP 请求量与错误尝试次数。
- `/api/v1/public/**`、登录注册接口和 `/actuator/health/**` 可匿名访问，其余 API 需要 Bearer 会话。
- `/`、`/workbench` 为公开访客预览；`/messages`、`/mail`、`/modules/:moduleId` 需要登录。
- 受保护页面登录后会返回原目标地址；会话过期会自动回到登录页。

## API 概览

| 领域 | 接口 |
| --- | --- |
| 认证 | `/api/v1/auth/*` |
| 公开工作台 | `GET /api/v1/public/workbench` |
| 工作台 | `GET /api/v1/workbench`、`POST /api/v1/workbench/items/{id}/complete` |
| 消息 | `/api/v1/chat/conversations`、`/contacts`、`/{id}`、`/{id}/messages`、`/{id}/read` |
| 邮件 | `/api/v1/mail/folders`、`/mails`、`/{id}`、`/{id}/reply`、`/{id}/read`、`/{id}/star`、`/{id}/move` |
| 提醒 | `/api/v1/notifications`、`/unread-count`、`/{id}/read`、`/read-all` |
| 搜索 | `GET /api/v1/search?q=...` |
| 业务模块 | `/api/v1/modules`、`/api/v1/modules/{key}` |

## 工程结构

```text
.
├─ src/
│  ├─ api/                 # 统一请求、认证、消息、邮件、工作台 API
│  ├─ app/                 # Vue Router 与登录守卫
│  ├─ auth/                # 会话状态与本地令牌存储
│  ├─ components/          # 顶栏、导航、搜索、提醒与设置
│  ├─ layouts/             # 主布局和会话过期处理
│  ├─ types/               # 前后端共享语义的 TypeScript 类型
│  ├─ utils/               # 时间等通用格式化
│  └─ views/               # 登录、工作台、消息、邮件、业务模块
├─ server/
│  └─ src/main/
│     ├─ java/com/gdjl/im/
│     │  ├─ auth/          # 认证控制器、服务接口/实现、DTO、实体、枚举、Mapper
│     │  ├─ chat/          # 会话与消息
│     │  ├─ mail/          # 邮件查询与命令
│     │  ├─ workspace/     # 工作台、搜索、提醒、模块
│     │  ├─ common/        # 常量、字典、异常、配置与工具
│     │  └─ security/      # 会话认证过滤器
│     └─ resources/
│        ├─ mapper/        # MyBatis XML
│        └─ db/migration/  # Flyway 迁移
└─ public/assets/          # 品牌、工程图片与液态玻璃资源
```

认证服务按职责拆分为验证码、注册、会话和门面服务，避免单个实现类承载全部认证流程。业务功能通过统一 `userId`、邮件实体和消息成员关系关联，不重复维护用户或会话数据。

## 验证命令

```powershell
npm run typecheck
npm run build
cd server
./mvnw.cmd test
```

## 生产注意

- 替换示例数据库账号、密码和 `IM_AUTH_OTP_SECRET`，密钥至少 32 个字符。
- 配置真实 SMTP、HTTPS、可信前端来源和反向代理限流。
- 移除演示种子数据，评估是否需要独立的后台管理流程维护模块与组织数据。
- 当前消息与邮件更新采用请求/响应刷新，若需要多人实时协同，可在同一会话模型上增加 WebSocket 或 SSE 推送。

第三方组件与图片来源见 `public/assets/SOURCES.md`。
