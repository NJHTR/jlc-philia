# 第 15 轮：沙箱 S1（未完成，但有实质发现）

| 项 | 值 |
|---|---|
| 任务 | OS 级沙箱 S1（受限令牌 + ACL） |
| 策略 | `FIRST` |
| 结果 | **BLOCKED —— 设计文档有漏掉的前提** |
| 测试 | 无（Rust 侧无测试框架，验收靠实测） |

---

## 做了什么

`sandbox/` Rust 项目：

```text
sandbox/
├─ Cargo.toml      windows 0.58 + serde
└─ src/main.rs     ~400 行
```

产物 `jlc-sandbox.exe` **164KB**，调用约定按文档 §5.2：

```text
jlc-sandbox.exe --policy <policy.json> -- <command...>
退出码：0 成功 / 非0 命令退出码 / 125 沙箱失败 / 126 被拒绝
```

已实现：受限令牌创建、SID 提取、ACL GRANT/DENY、`lpDesktop` 显式指定、
标准句柄继承、命令行引号处理。

---

## ★ 实测发现（这是本轮的价值）

**文档说"令牌 + ACL"就够了。实测不够。**

### 现象矩阵

| 令牌标志 | 读 System32 exe | 跑 exe | cmd 内建 |
|---|---|---|---|
| `DISABLE_MAX_PRIVILEGE\|LUA_TOKEN\|WRITE_RESTRICTED`（不传 restricting） | ❌ | ❌ | ✅ |
| 只 `WRITE_RESTRICTED` | ❌ | ❌ | ✅ |
| **只 `LUA_TOKEN`** | ✅ | ✅ | ✅ |
| `DISABLE_MAX_PRIVILEGE\|WRITE_RESTRICTED` | ❌ | ❌ | ✅ |

**排除法很干净：`WRITE_RESTRICTED` 是元凶。**

### 根因一：不传 `SidsToRestrict` 会剥夺自己的读权限

默认行为把**当前用户 SID** 也设成 deny-only → 连 `whoami.exe` 都读不到。

**修法（已验证）**：照 codex `token.rs`，传 `SidsToRestrict = [Everyone]`。

```rust
let entries = [SID_AND_ATTRIBUTES { Sid: psid_everyone, Attributes: 0 }];
CreateRestrictedToken(token, flags, None, None, Some(&entries), &mut new_token)?;
```

改后 `type C:\Windows\System32\whoami.exe` → **CAN-READ** ✅

### 根因二：Everyone 变 deny-only 后，`FILE_EXECUTE` 也没了

exe 的执行权限通常来自 `Everyone: (RX)` / `Users: (RX)`。
把 Everyone 设成 deny-only，**执行权限一起被剥夺**。

**为什么给工作区 GRANT 没用：**

```text
受限令牌的有效权限 = 用户SID ∩ LogonSID ∩ Everyone(restricting) ∩ …
```

我把 GRANT 加在**用户 SID** 上，但 Everyone 那一侧没权限，**交集为空**。

**实测验证**：把 `whoami.exe` 复制到**已 GRANT 的工作区**里，**仍然跑不了**。

---

## 所以文档哪里错了

| 文档原说法 | 实测 |
|---|---|
| "授予**受限令牌的 SID** 工作区写权限" | 受限令牌有多个 SID，授给用户 SID 无效 |
| 三层策略：令牌 / 授权工作区 / deny 敏感子目录 | 少了**给 restricting SID 授执行权限**这一步 |

**真实的策略是四步：**

```text
① 创建受限令牌（WRITE_RESTRICTED + SidsToRestrict=[Everyone]）
② 给 restricting SID 授予 READ_EXECUTE —— 系统目录/PATH/工具链
③ 给 restricting SID 授予 WRITE        —— 只在工作区
④ 工作区内 deny 敏感子目录
```

**第 ② 步是原设计漏掉的。没有它，沙箱不是"限制 agent"，是"关死 agent"。**

**〔这与文档自己的警告吻合〕** 它写过："只有令牌没有 ACL 时，工作区也会写不进去——
那不是沙箱，那是把 agent 关死。" **结论对，但漏了另一半：只有令牌没有执行授权，
连命令都跑不起来。**

---

## 留下的诊断工具

`JLC_SB_FLAGS` 环境变量可切换标志组合：

```bash
JLC_SB_FLAGS=lua-only       # 只 LUA_TOKEN
JLC_SB_FLAGS=write-only     # 只 WRITE_RESTRICTED
```
```

上面的矩阵就是这么测出来的。**下轮继续时直接用它对照。**

---

## 为什么判定 BLOCKED 而不是 FAIL

按协议 §5：`BLOCKED` = **缺外部条件或需要设计变更**。
这里两者都有：需要补第 ② 步设计（README/可行性文档已修正），
且需要在真实 PATH 上做批量 ACL 授予——这是个独立的设计决定。

**不是做不出来，是"按现在的设计做不出来"。**

---

## 下一步

1. **先做原型验证**：用 `SidsToDisable=[Everyone]` 替代 `SidsToRestrict`
   （语义更接近"Everyone 不算数但不剥夺执行"）——**待验证**
2. 若不行，实现 `grant_execute_for(Everyone, <PATH dirs>)`
3. 验收顺序：**先确保"沙箱内能跑 node"，再验证"写外部被拒"**

**第 3 点的顺序很重要**：我这一轮先测"写外部被拒"，结果通过了——
但那是**假阳性**，因为整个进程根本跑不起来。**必须先证明"能工作"，再证明"被限制"。**

---

## 一句教训

**"拒绝"不等于"沙箱生效"。** 一个什么都跑不了的沙箱，验收"写外部被拒"会通过，
但它没有证明任何隔离能力。**判据必须是"同一件事，沙箱内外结果不同"。**
