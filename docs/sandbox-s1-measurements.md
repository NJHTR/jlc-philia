# 沙箱 S1 实测记录（2026-11-27）

**结论：S1 未完成。设计文档里的"令牌 + ACL"方案有一个没写到的技术前提。**

---

## 实测到的现象

| 组合 | 读 System32 exe | 跑 exe | 跑 cmd 内建命令 |
|---|---|---|---|
| `DISABLE_MAX_PRIVILEGE \| LUA_TOKEN \| WRITE_RESTRICTED`（不传 restricting SID） | ❌ | ❌ | ✅ |
| 只 `WRITE_RESTRICTED` | ❌ | ❌ | ✅ |
| 只 `LUA_TOKEN` | ✅ | ✅ | ✅ |
| `DISABLE_MAX_PRIVILEGE \| WRITE_RESTRICTED` | ❌ | ❌ | ✅ |

**关键现象：**
- `cmd /c echo %PATH%` 能跑（内建命令，不需要读文件）
- `cmd /c where node` 跑不了（要读 PATH 里的目录）
- `whoami.exe` 能读（`type` 成功）但**不能执行**
- 把 `whoami.exe` 复制到**已 GRANT 给受限 SID 的工作区**里，**仍然跑不了**

---

## 根因（两条，都不在原设计里）

### ① `WRITE_RESTRICTED` 不传 `SidsToRestrict` 会剥夺自己的读权限

`CreateRestrictedToken(flags=WRITE_RESTRICTED, sidstorestrict=None)` 的默认行为
会让当前用户 SID 也进入 deny-only 状态 → 连 System32 里的 exe 都读不到。

**修法（已验证有效）**：传 `SidsToRestrict = [Everyone]`。

```rust
// 照 codex windows-sandbox-rs/src/token.rs
let entries = [SID_AND_ATTRIBUTES { Sid: psid_everyone, Attributes: 0 }];
CreateRestrictedToken(token, flags, None, None, Some(&entries), &mut new_token)?;
```

改后 `type C:\Windows\System32\whoami.exe` → **CAN-READ** ✅

### ② 但 Everyone 变 deny-only 后，`FILE_EXECUTE` 也没了

exe 的执行权限在 Windows 上通常由 `Everyone: (RX)` 或 `Users: (RX)` 提供。
把 Everyone 设成 deny-only，**执行权限一起被剥夺**。

**为什么给工作区 GRANT 也没用**：访问检查是**所有 SID 的交集**。
受限令牌的有效权限 = 用户 SID ∩ Logon SID ∩ Everyone(restricting) ∩ …
我把 GRANT 加在**用户 SID** 上，但 Everyone 那一侧没有权限，交集仍为空。

**所以 GRANT 必须加在 restricting SID（Everyone）上，或者不限制 Everyone。**

---

## 这意味着什么

| 文档原说法 | 实测 |
|---|---|
| "① 降低令牌权限 ② 授予**受限令牌的 SID** 工作区写权限" | 错。受限令牌有多个 SID，授给"令牌的 SID"（用户 SID）无效 |
| "我们只需要：创建受限令牌 / 授予工作区 / deny 敏感子目录" | 少了第三步：**还要给 restricting SID 授予执行权限**，否则什么都跑不了 |

**正确的三层应该是：**

```text
① 创建受限令牌（WRITE_RESTRICTED + SidsToRestrict=[Everyone]）
② 给 Everyone（restricting SID）授予：
     · READ_EXECUTE  —— 在系统目录 / PATH 目录 / 工具链目录
     · WRITE         —— 只在工作区
③ 工作区内 deny 敏感子目录
```

**第 ② 步的 READ_EXECUTE 是原设计漏掉的。** codex 用的是
`set_default_dacl` + capability SID，本质是同一件事的更精细版本。

---

## 下一步（S1 继续）

1. 实现 `grant_execute_for(Everyone, <system dirs>)`——按 PATH 逐个授予
   `FILE_GENERIC_READ | FILE_GENERIC_EXECUTE`
2. 或者反过来：**不把 Everyone 放进 restricting SIDs**，改用
   `SidsToDisable = [Everyone]`——disable 只影响该 SID 的 ACE，
   语义更接近"Everyone 的权限不算数但不剥夺执行"（**待验证**）
3. 验证顺序：先确保"沙箱内能跑 node"，再验证"写外部被拒"

**验收判据不变**（文档 §5）：同一命令跑两次，无沙箱能写 / 有沙箱被拒。

---

## 产物状态

`sandbox/` 已可编译，`jlc-sandbox.exe` 164KB，退出码约定（0/125/126）已实现。
`JLC_SB_FLAGS` 环境变量可切换令牌标志组合，用于对照实验——**这是本轮留下的诊断工具**。

---

## 方案 A（SidsToDisable）实测：不成立

2026-11-27 补测。`JLC_SB_MODE` 三种取值：

| 模式 | 读 whoami.exe | 跑外部 exe | cmd 内建 |
|---|---|---|---|
| `restrict`（Everyone 进 restricting 集合） | ✅ OK | ❌ | ✅ |
| `disable`（Everyone 标 deny-only） | ❌ 空输出 | ❌ | ✅ |
| `none`（不处理 Everyone） | ❌ Access denied | ❌ | ✅ |

**结论：`WRITE_RESTRICTED` 一旦启用，外部 exe 就无法执行，与 Everyone 的处理方式无关。**

### 精确定位到的分界

```text
cmd /c echo hi      ✅  （内建命令，不读文件）
cmd /c ver          ✅  （内建命令）
cmd /c whoami       ❌  （外部 exe）
直接 spawn whoami   ❌
```

**分界线是"是否需要由一个 exe 文件创建进程"，不是"是否需要读文件"。**

### 为什么文档里的启发式不成立

原假设："Everyone 变 deny-only 会连带剥夺 FILE_EXECUTE"。
实测显示，即使 Everyone 在 restricting 集合里（`restrict` 模式）读得到文件，
**执行仍然被拒**。所以问题不在 Everyone 的 ACE，而在
`WRITE_RESTRICTED` 引入的 restricting SID（S-1-5-33）**.

**S-1-5-33 在系统目录的 DACL 里没有 ACE**，访问检查的 restricting 一侧
拿不到 `FILE_EXECUTE`，于是任何 exe 都无法映射成进程。

---

## 推荐改道

| 方案 | 说明 | 代价 |
|---|---|---|
| **AppContainer** | Windows 现代沙箱：令牌带 AppContainer SID，文件/网络靠 capability 显式授予。**语义正好是我们要的白名单** | 实现较大（要建 AppContainer profile、授 capability） |
| **codex 的完整做法** | `WRITE_RESTRICTED` + capability SIDs + `set_default_dacl` + Logon SID + 私有桌面 | 需要照抄 ~600 行，且我们已验证它的简化版不成立 |
| **放弃 OS 级，靠进程内校验** | 目前 `resolveInWorkspace` 已覆盖工具路径 | 一旦加 `run_command` 就失效 |

**建议：先不上 `run_command`，沙箱押后到 AppContainer 那条路。
理由是"没有 run_command 就没有绕过路径"，这是当下唯一的真边界。**

---

# ★ S1 已通过（照 DSH 的实现改对了）

**转折点：去看 DSH 的 `packages/sandbox/sandbox-windows-acl`。**
它是纯 TypeScript + koffi FFI，~10 个文件，比 codex 的 ~10000 行 Rust 务实得多。

## 之前错在哪（三条，都是对照 DSH 源码发现的）

| # | 我原来做的 | DSH 做的 | 后果 |
|---|---|---|---|
| 1 | restricting 列表只有 Everyone | `[logonSid, Everyone, ...writeSids]` | **缺 logonSid → 外部 exe 全无法执行** |
| 2 | flags 含 `LUA_TOKEN` | 只有 `DISABLE_MAX_PRIVILEGE \| WRITE_RESTRICTED` | 多余且有害 |
| 3 | GRANT 授给**用户 SID** | 授给**私有 workspace SID**（`S-1-4-x-y`，路径 sha256 派生） | 授给用户 SID 在 restricted 令牌下无效 |

**第 1 条是根因。** DSH 的注释原话：

> "The restricted token needs it for **WinSta0/desktop and other per-logon objects**."

## 改后实测

### exe 能跑了

```text
沙箱内 node -e "console.log('NODE-OK')"  →  NODE-OK   (exit 0)
```

### 验收矩阵（这才是文档要的判据）

| 操作 | 无沙箱 | 有沙箱 |
|---|---|---|
| 写 `%USERPROFILE%\sb-probe.txt` | `WROTE` | **`DENIED:EPERM`** ✅ |
| 写工作区 `sb-ws\b.txt` | `WROTE` | `WROTE` ✅ |
| 读 `package.json` | OK | `READ-OK len=731` ✅ |

**同一命令跑两遍，沙箱外能写、沙箱内被拒，而工作区仍可写。**

## 完整策略（可直接实现）

```text
① OpenProcessToken(当前进程)
② 扫 TokenGroups 找 SE_GROUP_LOGON_ID → logonSid
③ workspaceSid = "S-1-4-" + sha256(规范路径) 前两个 u32 % (2^30-1) + 1
④ CreateRestrictedToken(
     flags = DISABLE_MAX_PRIVILEGE | WRITE_RESTRICTED,
     restricting = [logonSid, Everyone, workspaceSid])
⑤ GRANT workspaceSid 写权限 → 工作区根
⑥ DENY  workspaceSid 写权限 → 工作区内 .jlc/.git 等
⑦ CreateProcessAsUserW(受限令牌, lpDesktop="winsta0\\default", 继承标准句柄)
```

**关键认知：这是白名单。** workspaceSid 只被授在工作区树上，
所以"能写的地方"是显式列出来的；其余一律写不了，不需要枚举。

## 与 DSH 的差异（我们简化了什么）

| DSH | 我们 | 为什么可以省 |
|---|---|---|
| 每 session 私有临时目录 + temp SID | 无 | 我们暂不需要 agent 写临时文件 |
| `additionalWritableRoots` 多根授权 | 单根 | 当前一个 agent 一个工作区 |
| capability SID 体系 | 无 | 不做能力委托 |

## 遗留

- `whoami` 类命令仍失败（要读 SAM，需要管理员）——**这是正确行为**
- 未做网络过滤（S5）
- 未做违规事件上报（S2）
- 沙箱还没接进 `run_command` 工具（工具还没写）
