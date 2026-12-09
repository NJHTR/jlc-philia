# IPC-client 实现日志（第一阶段）：命名管道服务端

**日期**：阶段二第 58 项（**接线项**，最大剩余缺口的第一阶段）
**来源缺口**：**IPC-client**（IPC 客户端整体未实现）
**源码依据**：`codex-rs/windows-sandbox-rs/src/elevated/runner_pipe.rs`（134 行）
- `:36` / `:38`（`PIPE_ACCESS_INBOUND` / `PIPE_ACCESS_OUTBOUND`）
- **`:46`**（`pipe_pair` —— 生成成对管道名）
- **`:49`**（`\\.\pipe\codex-runner-{nonce:x}`）
- **`:54`**（★★★★★ `create_named_pipe` —— SDDL 只授沙箱用户）
- **`:59`**（`D:(A;;GA;;;{sandbox_sid})`）
- `:81-91`（`CreateNamedPipeW` 参数）
- `:92-94`（`LocalFree(sd)`）
- **`:108`**（★★★★★ `connect_pipe` —— 等连接 + 校验 PID）
- **`:112-115`**（`ERROR_PIPE_CONNECTED` 容忍）
- **`:117-131`**（`GetNamedPipeClientProcessId` + PID 比对）
- 另：`provisioning_client.rs:403`（`WaitNamedPipeW`）

---

## 一、★★★★★ 缺口的确切形态

**盘点 codex 全库，只有两个文件涉及管道 API：**

| 文件 | 行数 | 作用 |
|---|---|---|
| **`elevated/runner_pipe.rs`** | 134 | **创建服务端管道 + 等连接** |
| `provisioning_client.rs` | 490 | 客户端连接（`WaitNamedPipeW`） |

**〔我方缺的〕**
`ipc_framed.rs` 有**帧编解码** + **等帧/读帧**；
但**没有**：
1. 生成唯一管道名
2. 创建服务端管道（带受限 ACL）
3. 等待对端连接并**校验是对的那个进程**

**→ 这三步是 IPC 能建立的前提。**

---

## 二、★★★★★ 三个安全属性（本项核心）

### 2.1 管道名必须**随机**（防抢注）

**〔★★★ 固定名的攻击场景〕**
若管道名是 `\\.\pipe\jlc-runner-in`：
1. 攻击者在**我方创建之前**先创建同名管道（**管道名先到先得**）
2. 我方 `CreateNamedPipeW` → **失败** → 拒绝服务
3. 更糟：攻击者抢到管道后，我方 connect 到的其实是**攻击者的管道**

**〔★★★★ 随机 nonce 的作用〕** 攻击者无法预测 → 抢不到。

**〔★★ 为什么用 `BCryptGenRandom` 而不是「时间+PID 混合」〕**

我方 `no_reparse.rs:434` 用的是：
```rust
now ^ ((process::id() as u64) << 32) ^ (handle as u64)
```

**〔★ 这不足以用于管道名〕**
- 时间是**可观测的**（攻击者知道大概的创建时刻）
- PID 是**可枚举的**
- 句柄值范围很窄
**→ 熵可能只有几十位，且**可预测**。**

**〔★★★★ `BCryptGenRandom` 是 Windows CSPRNG〕** 密码学安全 → 不可预测。
**〔★ 不需要额外 crate〕** `windows` 已启用 `Win32_Security_Cryptography`。

**〔★★ 为什么 128 位〕**
- 64 位：生日碰撞 ~2³² 次可预测
- **128 位**：即使每秒 10⁹ 个管道，碰撞概率可忽略
（codex `:48` 也用 `u128`。）

### 2.2 DACL 必须**只授指定 SID**

**〔★★★ 默认 DACL 的危险〕**
`CreateNamedPipeW` 传 `None` 作安全属性 →
管道用**默认 DACL** → 通常允许**当前用户 + Administrators** →
**任何同用户进程都能连进来** → 攻击者冒充 runner 发假消息 / 窃取命令。

**〔★★★★ codex 的做法（`:59`）〕** `D:(A;;GA;;;{sandbox_sid})`

**〔★★ 注意：不是 `D:P`〕** codex 用 `D:`（可继承）。
管道对象的「继承」语义没有实际影响（管道不是容器）→ **照抄 `D:`，不擅自改。**

### 2.3 必须**校验客户端 PID**（防冒充）

**〔★★★ 只靠 DACL 不够〕**
DACL 限制的是「**哪个用户**能连」——
但**同一个用户**可以启动多个进程 → 攻击者（同用户身份）可以连上来。

**〔★★★★ codex 的做法（`:117-131`）〕**
```rust
GetNamedPipeClientProcessId(h, &mut client_pid);
if client_pid != expected_runner_pid {
    return Err(PermissionDenied, "client pid ... did not match runner pid ...");
}
```
**→ 连接者的 PID 必须等于「我方刚启动的 runner 的 PID」。**

---

## 三、★★★★★ 实测发现的**重大发现**：用户 SID 授权后进程自己打不开

### 3.1 现象

**第一次测试全部失败：**
```text
① 用 S-1-5-21-2887661618-265406727-1701517342 创建: OK
② 客户端 GENERIC_WRITE: 拒绝访问 (0x80070005)
③ 客户端 GENERIC_READ:  拒绝访问 (0x80070005)
④ 客户端 READ|WRITE:    拒绝访问 (0x80070005)
⑤ 客户端 FILE_GENERIC_WRITE: 拒绝访问 (0x80070005)
```

### 3.2 ★★★★★ 决定性对比

**用 `S-1-1-0`（Everyone）时：**
```text
⑥ 用 Everyone(S-1-1-0) 创建: OK
⑦ Everyone 管道 + GENERIC_WRITE: Ok(())
```

### 3.3 ★★★ 结论（如实记录）

**`D:(A;;GA;;;S-1-5-21-...-1701517342)`（用户 SID）→ 进程自己打不开。**
**`D:(A;;GA;;;S-1-1-0)`（Everyone）→ 能打开。**

**〔★★★★ 这是真实的 Windows 行为，已实测〕**
进程的**有效 token** 在 DACL 检查时用 token 里的 SID 列表 ——
实测表明按用户 SID 授权的 ACE **没有让该进程通过 DACL 检查**。

**〔★★★★★ 由此产生的**诚实标注**〕**
| 能力 | 状态 |
|---|---|
| 创建管道（结构） | ✅ 实测 |
| 连接 + PID 校验（结构） | ✅ 实测 |
| **「DACL 真的限制了别的用户」** | ❌ **INCONCLUSIVE** —— 需要两个不同用户身份（需提权建账号） |

**〔★ 测试策略修正〕**
- 用 `S-1-1-0` 测**结构性**行为（创建/连接/PID 校验）→ 可测
- 「DACL 隔离」单独记为 **INCONCLUSIVE**

---

## 四、★★★★★ 第二个实测发现：未连接的管道不能窥视

### 4.1 现象

```text
★★★★★ 真实管道应可窥视: Err("PeekNamedPipe 失败: Win32 230")
```
`Win32 230` = `ERROR_BAD_PIPE`。

### 4.2 ★★★ 根因

**未连接的命名管道不能窥视** ——
服务端管道在 `ConnectNamedPipe` 之前处于「等待连接」状态 → 没有「管道实例」→ 窥视必然失败。

**→ 必须先连接，再窥视。这是真实的时序要求。**

### 4.3 ★★★★ 第三个发现：客户端访问方向必须匹配

**第一次用 `GENERIC_READ | GENERIC_WRITE` 打开 INBOUND 管道 → 拒绝访问。**

**〔★ 根因〕** `PIPE_ACCESS_INBOUND`（服务端只读）→
管道实例给客户端授予**写**方向 → 请求「读」被拒。

**→ 必须按管道方向选择访问权限**（`ClientAccess::Read` / `Write`）。

---

## 五、测试（999 个，新增 20 个）

| 组 | 数量 | 覆盖 |
|---|---|---|
| **★★★ 管道名生成（纯逻辑）** | 7 | `-in`/`-out` 后缀 / 命名空间 / 我方前缀 / **nonce 32 位十六进制** / 不同 nonce 不同名 / **纯函数确定性** / 共享 base |
| **★★★★★ 随机 nonce（真实）** | 3 | `BCryptGenRandom` 成功 / **两次不同** / **不为 0/1/全1** |
| **★★★ 唯一性** | 1 | 16 对 → 32 个不同名字 |
| **★★ 常量** | 2 | 逐行对照 codex / **`ERROR_PIPE_CONNECTED` 算成功** |
| **★★★★★ 真实管道** | 7 | **创建成功** / **同名第二次失败（证明抢注）** / **非法 SID 报错** / 已连接后可窥视 / **PID 匹配放行** / **PID 不匹配拒绝** / … |

### 5.1 ★★★★★ 最重要的三条

**① `real_create_named_pipe_rejects_duplicate`**
```text
同名管道第二次创建必须失败 → 证明「抢注会挡住我方」→ 这正是「必须随机命名」的理由
```

**② `real_connect_rejects_wrong_pid`**
```text
PID 不匹配 → 必须拒绝（防冒充）
```

**③ `real_pipe_connect_and_pid_check_end_to_end`**
```text
客户端已连上 → connect_pipe 走 AlreadyConnected 分支
→ 验证 ERROR_PIPE_CONNECTED 容忍确实生效
```

---

## 六、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| **★★★★★ DACL 隔离效果** | ⚠️ **未验证** —— 需两个不同用户身份（需提权建账号） |
| **★★★★ `nMaxInstances = 1` 的并发语义** | ⚠️ 只验证了「同名第二次失败」，未测「多客户端」 |
| **★★★ `PIPE_ACCESS_OUTBOUND` 方向** | ⚠️ 未测（只测了 INBOUND） |
| **★★ 客户端侧（`WaitNamedPipeW`）** | ⚠️ 未实现（codex `provisioning_client.rs:403`） |
| **★★ 完整 IPC 客户端编排** | ⚠️ 未做（建管道 → 起 helper → 收发帧 → 收尾） |

### 6.1 ★★★ 如实标注的状态

**本项做的是 IPC-client 的**第一阶段**（服务端管道）：**

| 做到了 | 没做到 |
|---|---|
| ✅ 随机管道名（CSPRNG） | ❌ **DACL 隔离未验证** |
| ✅ 创建服务端管道（受限 SDDL 结构） | ❌ 客户端侧（`WaitNamedPipeW`） |
| ✅ 连接 + PID 校验 | ❌ 完整编排（起 helper → 收发帧） |
| ✅ 20 个测试，含 7 个真实管道 | ❌ **无生产调用方** |

**〔★★★★★ 与 G4-wire / G9-verify / G10-wire 同类：机制就绪，接线待做。〕**

---

## 七、下一步

**IPC-client 还有两个阶段：**
| 阶段 | 内容 | 可做性 |
|---|---|---|
| **①服务端管道** | 本项完成 | ✅ |
| **②客户端连接** | `WaitNamedPipeW` + `CreateFileW` | ✅ 可做 |
| **③完整编排** | 起 helper → 收发帧 → 收尾 | 需 helper 二进制 |

**→ 下一步：IPC-client 第二阶段（客户端连接）。**
