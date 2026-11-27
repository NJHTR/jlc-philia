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
