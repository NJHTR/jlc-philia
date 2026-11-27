# 第 17 轮：完整用户模块

| 项 | 值 |
|---|---|
| 任务 | 完整用户认证（不是最小可用） |
| 策略 | `FIRST`（先读 `server/` 的 Java 后端做契约） |
| 结果 | **PASS** |
| 测试 | 315 → 342（+27） |

---

## 为什么照 `server/` 而不是自己设计

仓库里有一个**完整的 Java 后端**（Spring Boot + MySQL），前端 `src/api/auth.ts`
就是照它写的。`serve.ts` 当初也特意"保持与旧后端相同的路径与字段名"。

**所以契约已经存在，我不该发明新的。**

读了：

| 文件 | 给了什么 |
|---|---|
| `AuthApi.java` / `AuthController.java` | 6 个端点 |
| `dto/*.java` | 请求/响应形状（前端直接消费） |
| `AuthErrorCode.java` | 13 个错误码 + HTTP 状态 + 中文文案 |
| `AuthHashService.java` | 归一、sha256、HMAC、secureToken |
| `SessionServiceImpl.java` | 登录（含 dummy hash） |
| `RegistrationCodeServiceImpl.java` | 验证码（含限流、冷却、失败上限） |
| `AuthProperties.java` | 所有 TTL 与上限的默认值 |

---

## 实现的 6 个端点

```text
POST /api/v1/auth/registration-codes          申请验证码
POST /api/v1/auth/registration-codes/verify   校验 → verificationToken
POST /api/v1/auth/registrations               用 token 建账号
POST /api/v1/auth/login                       登录 → accessToken
GET  /api/v1/auth/me                          当前用户
POST /api/v1/auth/logout                      撤销令牌（204）
```

**响应形状与 `src/types/auth.ts` 完全一致**（有测试钉住）：

```ts
// AuthSession
{ accessToken, expiresAt, user }
// AuthUser
{ id: number, email, displayName, role, department, jobTitle, avatarColor }
```

---

## 十条安全语义，每条都对应一种攻击

| 语义 | 防什么 |
|---|---|
| 邮箱统一小写归一 | 大小写绕过产生两个账号 |
| 用户不存在也走一次 scrypt（dummy hash） | **时序侧信道枚举邮箱** |
| 令牌只存 `sha256` | 拖库拿到明文令牌 |
| 验证码是 `HMAC(email:code)` | 离线爆破（裸 sha256 可彩虹表） |
| 常量时间比较 | 逐字节试探验证码 |
| 失败 5 次后锁 | 在线爆破 6 位数（100 万种） |
| 验证码一次性（用完清 hash） | 重放 |
| verificationToken 一次性 | 重放注册 |
| 已注册邮箱返回**同样的成功消息** | **账号枚举** |
| 登出是软删除（`revokedAt`） | 保留审计；且幂等 |

---

## 零依赖的取舍：bcrypt → scrypt

Java 后端用 `BCryptPasswordEncoder(12)`。我们是零依赖，用 `node:crypto` 的 **scrypt**。

| | bcrypt | scrypt |
|---|---|---|
| 抗 GPU | ✅ | ✅ 更强（内存硬） |
| 参数 | cost 12 | N=16384, r=8, p=1 |
| 互通 | ❌ | ❌ |

**为什么可以接受不互通**：两套后端各自独立部署，不共享口令库。
如果将来要迁移，做法是"登录时识别 bcrypt 前缀 → 校验成功后重新用 scrypt 哈希"（渐进迁移），
而不是让两套并存。

**哈希格式自带参数**：`scrypt$16384$8$1$<salt>$<hash>`。
所以将来调参不会让老口令失效。

---

## 三次破坏验证

| 破坏 | 结果 |
|---|---|
| 已注册邮箱直接抛错（枚举） | ✅ 1 条挂 |
| 令牌存明文 | ✅ **3 条挂**（拖库、登出、多会话） |
| 不清 `codeHash`（验证码可重放） | ✅ 1 条挂 |

---

## 端到端实测（真 HTTP）

```text
③ 注册: 200 {"message":"注册成功，请登录。"}
④ 登录: 200
   user: {"id":1,"email":"wang@example.com","displayName":"老王","role":"MEMBER",
          "department":"新成员","jobTitle":"待完善","avatarColor":"#5d7285"}
⑤ /me: 200 wang@example.com
⑥ 大写邮箱登录: 200
⑦ 登出: 204
⑧ 登出后 /me: 401 AUTHENTICATION_REQUIRED
⑨ 令牌明文落盘: false
   口令明文落盘: false
```

---

## 一个本地部署的真问题：没有 SMTP

Java 后端发真邮件。本地 `serve` 没有 SMTP，但**注册流程必须能真跑通**。

做法：默认「控制台通道」——

```text
[jlc-auth] 验证码 980317 → wang@example.com（已写入 auth/last-code.txt）
```

写到 `auth/last-code.txt`，同时打到 stderr。

**〔为什么写在文件里而不是只打日志〕** 因为前端在浏览器里，看不到终端。
开发时能 `cat` 出验证码继续走流程。

**〔这是明示的开发态行为，不是漏实现〕** 真部署时 `sendCode` 换成 SMTP/HTTP 通道即可
（接口已经留好）。文档和代码注释都写清楚了。

---

## 验证汇总

```text
编译                exit 0
auth 验收           27/27，exit 0
全量                342 tests / 341 pass / 0 fail / 1 skipped
端到端              HTTP 完整注册登录流程跑通
```

---

## 遗留

| 项 | 说明 |
|---|---|
| **IP 限流是近似的** | Java 后端有独立 IP 计数表；我用"窗口内 verifications 条数"近似。本地单用户够用，但不是真 IP 维度 |
| 没有邮箱验证的"改密码/找回" | 原后端也没有，暂不做 |
| 没有角色管理 | `role` 只有 `MEMBER`，`ADMIN` 未使用 |
| **前端还没接** | `src/api/auth.ts` 一行不用改，但会话 id 类型还不匹配（见下） |

---

## 下一个任务：前端联调

`src/api/auth.ts` 与 `src/types/auth.ts` **完全不用改**——契约对齐了。

要改的是别处：

| 位置 | 问题 |
|---|---|
| `src/types/chat.ts` | 会话 id 是 `number`，`local/` 用 string |
| `src/api/mail.ts` / `MailView.vue` | 邮件与我们无关 |
| `WorkbenchView.vue` | 是别的产品的工作台 |
| vite proxy | 现在指向 `localhost:8080`（Java 后端），要指 `serve` |

**先只做消息页**：登录 → 会话列表 → 发消息 → 看 agent 回复。
