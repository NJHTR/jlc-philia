# 工作区·权限·沙箱：融合设计（codex + DSH + 我方）

> 版本 **v0.1**（设计阶段）
> 前置文档：`docs/permission-sandbox-design.md` v1.51（我方原设计）
> 源码基准：
> - codex `D:\refs\codex\codex-rs\windows-sandbox-rs`（121 文件 / 24,248 行非测试）
> - DSH `D:\refs\dsh\packages\sandbox`（22 源码 / 4,029 行；32 测试 / 7,668 行）

---

## 一、三方基线（实测数字，非估算）

| | 源码规模 | 测试规模 | 语言 |
|---|---|---|---|
| **codex** | 24,248 行 / 82 文件 | 6,370 行 | Rust |
| **DSH** | 4,029 行 / 22 文件 | **7,668 行**（1.9×源码） | TS + koffi FFI |
| **我方** | Rust 2,779 + TS 6,498 | — | Rust + TS |

**DSH 用 1/6 的代码量做到与 codex 相当，因为它直接 FFI 调 Win32，无跨语言边界。**
**但 DSH 的测试密度是 codex 的 1.2×、源码的 1.9×** —— 那是它敢用少量代码的理由。

---

## 二、49 项能力盘点（基于生产代码真实 API 计数）

| 状态 | 数量 |
|---|---|
| ✅ 完整 | 22 |
| ◐ 半实现 | 1（WFP：能开引擎，装不了过滤器） |
| ❌ 缺失 | 26 |

**待补 27 项**（含半实现的 W1）。逐项见 `.loop/fusion/gaps-v2.json`。

---

## 三、融合架构：五层依赖图

```text
第 0 层（无依赖，可立即实现）
├── A10 拒绝 reparse point          [codex 独有]
├── A11 所有者可信校验               [codex 独有，我方改良判据]
├── A12 拒绝文件系统根               [codex + DSH 各一半]
├── A6  读白名单解析（glob→路径）    [codex 独有]
├── A9  路径级互斥                   [codex 独有，DSH 只有进程内锁]
├── I1  专用账号创建 + 组            [codex 独有]
├── P3  私有桌面/窗口站              [codex 独有]
└── P4  stdio 接管                  [我方已有基础]

第 1 层（依赖第 0 层）
├── A7  deny-read ACL 增量状态       ← A6
├── A8  grant 生命周期               ← A1(已完成)   [DSH 独有]
├── I2  密码 DPAPI                  ← I1
├── I4  setup marker 版本校验        ← I1
├── I5  隐藏账号                    ← I1
├── S1  提权 helper 查找/启动        ← I1
├── Y2  external-sandbox 模式        ← Y1(已完成)
└── Y3  Rust 策略带 network          ← Y1(已完成)

第 2 层
├── H1  helper 物化                 ← S1
├── I3  LogonUser                   ← I1, I2
├── S2  singleflight                ← S1
├── S4  helper 失败上报              ← S1
└── W1  WFP 引擎+sublayer+filter     ← Y3   ◐ 半实现

第 3 层
├── H2  command-runner 独立进程      ← H1
├── I6  retained logons             ← I3
├── U1  卸载全流程                   ← I1, W1, S1
└── W2  按 SID 的 BLOCK 滤镜         ← W1

第 4 层
├── H3  elevated runner IPC         ← H2
└── W3  persistent 规则              ← W1, W2
```

**实现顺序（拓扑序）：**
```text
A10 → A11 → A12 → A6 → A9 → I1 → P3 → P4
  → A7 → A8 → I2 → I4 → I5 → S1 → Y2 → Y3
  → H1 → I3 → S2 → S4 → W1
  → H2 → I6 → U1 → W2
  → H3 → W3
```

---

## 四、三家在做同一件事上的真实差异

### 4.1 核心机制：三方等价

| 机制 | codex | DSH | 我方 |
|---|---|---|---|
| `CreateRestrictedToken` + `DISABLE_MAX_PRIVILEGE` | ✅ | ✅ | ✅ |
| `WRITE_RESTRICTED` | ✅ | ✅ | ✅ |
| 三 restricting SID（logon/Everyone/workspace） | ✅ | ✅ | ✅ |
| Low 完整性标签（D2） | ✅ | ✅ | ✅ |
| 父目录 `FILE_DELETE_CHILD` deny（D1） | ✅ | ✅ | ✅ |
| fail-closed（任何 Win32 失败都不放行） | ✅ | ✅ | ✅ |

**→ 核心隔离能力我们不落后。**

### 4.2 外围三层：差距所在

| 层 | codex | DSH | 我方 |
|---|---|---|---|
| **提权 helper 分层** | `setup.rs` 2,758 + `setup_provisioning` 1,589 + helper 1,214 ≈ **5,500 行** | ❌ 无 | ❌ **0** |
| **读白名单** | `deny_read_resolver.rs` 715 + `deny_read_state.rs` 179 ≈ **894 行** | ❌ 明确不做 | ❌ **0** |
| **账号身份** | `identity.rs` 628 + `sandbox_users.rs` 527 + `hide_users.rs` 199 ≈ **1,354 行** | ❌ 无 | ❌ **0** |

**这三层是 codex 独有的——DSH 因为定位不同（不做服务、不做读限制）而不需要它们。**

### 4.3 DSH 独占的一项

**`AclWriteGrant`（`grant.ts` 134 行）** —— 授权对象的生命周期管理：
- `standingPaths`（常驻，跨会话复用缓存）
- `revocablePaths`（临时，`dispose()` 撤销）

**codex 没有这个概念** —— 它的 ACL 改动是"改了就改了"，靠 `uninstall` 清理。

**→ 这是 DSH 的一个真实改进，我们要采。**

---

## 五、设计原则（从两家源码归纳，不是空话）

| 原则 | 来源 |
|---|---|
| **fail-closed：判不了就当拒绝** | `ReadDenyMatcher::is_local_path_read_denied` 两条 `return true`（`protocol/src/permissions.rs:392-400`） |
| **畸形输入在展开阶段报错，在运行时全拒** | codex `InvalidDenyReadGlobBehavior::ReturnError` vs `FailClosed`（`permissions.rs:350-360`） |
| **幂等操作用单飞，不排队** | codex `acquire_read_acl_mutex` 拿不到返回 `None`（`read_acl_mutex.rs:46-54`） |
| **句柄级判定优于路径字符串判定** | codex `ensure_handle_is_not_filesystem_root`（`acl.rs:991`） |
| **继承 ACE 是全树传播，必须缓存** | DSH README "eager full-tree propagation… tens of seconds" |
| **同一模式出现多次时要搜全再改** | 本会话第 4 次漏网 flaky 的教训 |
| **测试密度要高于源码密度** | DSH 测试 7,668 行 vs 源码 4,029 行 |

---

## 六、我方对两家的改良点（不是照抄）

| 项 | 两家原样 | 我方改良 | 理由 |
|---|---|---|---|
| **A10 父目录链** | codex 只用 `OPEN_REPARSE_POINT` 管最终分量 | **逐级检查父链** | **实测证实**：`link\inner` 带标志仍能打开（`probe_reparse`） |
| **A11 所有者判据** | codex 检「是否 Administrators/SYSTEM/TrustedInstaller」 | **「所有者是自己 或 可信」** | codex 的语义是 shadow check；照抄会拒绝所有正常用户目录 |
| **A12 词法早拒** | codex 只在施加 ACE 时查 | **装配阶段先词法拒** | 早失败，错误信息更清晰 |
| **A9 锁粒度** | codex 一把全局锁 `Local\CodexSandboxReadAcl` | **按路径分组** | 多工作区不该互相串行 |
| **A6 展开数量上限** | codex 只限深度 | **加 `max_paths` 上限** | 深度内也可能几十万条 |
| **A11/A12 用 WellKnownSid** | codex 用 `LookupAccountNameW` | **`CreateWellKnownSid`** | 省一次系统调用（实测两者结果一致） |

---

## 七、两家的缺口（我们不要照抄）

| 缺口 | 谁 | 证据 |
|---|---|---|
| **ACL 层不检查 reparse** | codex | `acl.rs` 全文无 reparse；只在 `file_write.rs` 用 |
| **父目录链 reparse** | codex | 实测 `probe_reparse` 用例③ |
| **读限制完全不支持** | DSH | README "Read-side confinement … out of scope" |
| **网络策略完全不支持** | DSH | 同上 |
| **账号隔离无** | DSH | 只有 restricted token，无独立账号 |
| **进程内锁挡不住跨进程** | DSH | `acl.ts` 的 `withPathLock` 是进程内 |

---

## 八、设计进度（阶段一完成）

### 8.1 全部 27 项已设计

| 层 | 能力 | 出处数 | 关键实测 |
|---|---|---|---|
| **0** | A10 拒绝 reparse | 23 | `probe_reparse`：父链 junction 不被拦截（真实缺口） |
| 0 | A11 所有者校验 | 13 | `probe_sid`：`LookupAccountNameW("Administrators")` 成功 |
| 0 | A12 拒绝根目录 | 6 | `probe_finalpath`：2-u16 缓冲技巧可识别 junction→根 |
| 0 | A6 读白名单解析 | 22 | 读源码 |
| 0 | A9 路径互斥 | 5 | `probe_mutex`：8 并发 → 恰好 1 GOT / 7 MISSED(183) |
| 0 | I1 账号创建 + 组 | 22 | `probe_account`：纯随机 1000 样本 32 个缺数字（3.2%） |
| 0 | P3 私有桌面 | 31 | `probe_desktop`：四组全 PASS |
| 0 | P4 stdio 接管 | 16 | 三个 `.cjs` 探针对照链 |
| **1** | A7 deny-read 增量状态 | 30 | `probe_materialize`：**目录占位阻止同名文件创建（错误 5）** |
| 1 | A8 grant 生命周期 | 28 | 读 `acl.ts` 430 行 |
| 1 | I2 DPAPI | 22 | `probe_dpapi` + `probe_dpapi_scope` |
| 1 | I4 marker | 21 | 实测真实 marker：**9 字段 vs 源码 7 字段**、**D:P 保护 ACL 生效** |
| 1 | I5 隐藏账号 | 24 | `probe_hide_users`：解开 codex 日志里 Default 报错的真实原因 |
| 1 | S1 helper 查找 | 26 | `probe_shellexecute`：**UAC 阻塞线程（consent.exe 出现）** |
| 1 | Y2 external-sandbox | 19 | `probe_container`：本机不在容器 → **INCONCLUSIVE** |
| 1 | Y3 network 字段 | 13 | `probe_policy_compat`：四用例全部通过 |
| **2** | W1 WFP | 28 | `probe_wfp_filter`：未提权全 5 |
| 2 | S4 错误上报 | 20 | `probe_redact`：**朴素替换漏掉小写路径（泄露）** |
| 2 | I3 LogonUser | 21 | `probe_logon`：四条失败路径事实 |
| 2 | H1 helper 物化 | 20 | `probe_copy_acl` + `icacls`：**`fs::copy` 不复制 ACL（推翻 codex 注释）** |
| 2 | *S2 singleflight* | — | **由 H2 覆盖** |
| **3** | H2 singleflight | 22 | `probe_singleflight`：五项通过 + **leader/follower 错误形态不对称** |
| 3 | I6 retained logons | 20 | `probe_luid`：LUID 标识登录会话不标识句柄 |
| 3 | U1 卸载全流程 | 25 | `probe_uninstall`：**三条推翻预期** |
| 3 | *W2 BLOCK 滤镜* | — | **由 W1 覆盖** |
| **4** | W3 persistent 规则 | 18 | 三条路径受阻（需管理员）→ 用静态约束破坏验证替代 |
| 4 | H3 elevated runner IPC | 21 | `probe_framing`：八项边界 + **发现静默丢帧缺陷** |

**27 / 27 完成。** 出处总数 **526 处**，平均 **21 处/份**。

### 8.2 两项显式覆盖（不虚增进度）

| 被覆盖 | 覆盖者 | 理由 |
|---|---|---|
| **S2** | **H2** | S2 的 cap 是「★ singleflight」，与 H2 同一能力 |
| **W2** | **W1** | W2 的 cap 是「★ 按 SID 的 BLOCK 滤镜」，W1 已含 `UserMatchCondition` + `FWP_ACTION_BLOCK` |

为它们各写一份文档 = 把同一件事写两遍。核验脚本已支持 `coveredBy` 并做过破坏验证（三个场景全部抓到）。

### 8.3 阶段一结束条件（核验通过 18/18）

```text
[条件①] 差距表覆盖两家全部沙箱模块
  ✅ 49 项（22 yes / 1 partial / 26 no）
  ✅ codex 121 个函数/类型，dsh 54 个文件（22 生产 + 32 测试）
  ✅ 所有 no/partial 项都有设计或被显式覆盖

[条件②] 融合设计文档每点有源码出处
  ✅ 25 份设计，526 处出处，平均 21 处/份
  ✅ 每份都有「未解/INCONCLUSIVE」「取舍」「我方」章节

[条件③] 核验脚本全绿
  ✅ 通过 25 / 失败 0，状态对账一致
```

### 8.4 实测资产

| 类别 | 数量 |
|---|---|
| Rust 探针 `probe_*.rs` | **28 个** |
| `.cjs` 探针/核验 | **4 个** |
| 核验脚本 `.loop/verify-*.cjs` | **18 个** |
| 融合核验脚本 | **4 个**（`verify-fusion-design` / `verify-phase1-complete` / `audit-cargo-bins` / `break-test-coveredby`） |

### 8.5 实测推翻推断累计 16 处

| # | 推断 | 实测 |
|---|---|---|
| 1 | `resolve_sid` 依赖本地化 | 英文 canonical 名任何语言都能查 |
| 2 | codex 只加组成员不建组 | `winutil.rs:226` 确实建组 |
| 3 | 目录占位无害 | **阻止同名文件创建（错误 5）** |
| 4 | 私有桌面与受限令牌不兼容 | 兼容（探针令牌构造错了） |
| 5 | 容器里建令牌可能失败 | **无法验证（本机不在容器内）** |
| 6 | 交叉解密会失败 | 成功（blob 自带作用域标记） |
| 7 | DPAPI 无完整性校验 | 有（偏移 20+ 触发 err=13） |
| 8 | `C:\Users\Default` 隐藏失败是 bug | 真实 Windows 行为 |
| 9 | UAC 调用会立即返回 | **阻塞线程**（`consent.exe` 出现） |
| 10 | 朴素脱敏只是「误伤」 | 还会**漏掉小写路径（泄露）** |
| 11 | 空用户名返回凭据错误 | `ERROR_INVALID_PARAMETER(87)` |
| 12 | 「已注册 probe」 | **一直靠 autobins**（见 `CORRECTION-cargo-bins.md`） |
| 13 | 删账号需要权限 | **删不存在的对象不需要权限**（2221/2220） |
| 14 | `DeleteProfileW` 对不存在 SID → `FILE_NOT_FOUND` | **1314 `ERROR_PRIVILEGE_NOT_HELD`** |
| 15 | `NetUserDel` 未提权 → `ACCESS_DENIED` | **2221 `NERR_UserNotFound`** |
| 16 | `NetUserGetInfo` 需要管理员 | **能读**（`0x00010201`） |

### 8.6 发现的 codex/DSH 真实缺陷（不照抄）

| # | 缺陷 | 证据 |
|---|---|---|
| 1 | codex `create_dir_all` 物化 deny-read 目标是**破坏性的**（文件型目标变目录） | `probe_materialize`：`ERROR_ACCESS_DENIED(5)` |
| 2 | codex 的 `fs::copy` 注释**不准确**（说不复制 ACL 是错的 —— 它本来就不复制） | `probe_copy_acl` + `icacls` 双工具交叉验证 |
| 3 | codex leader/follower 错误形态**不对称**（取决于是否 leader） | `probe_singleflight` [2] |
| 4 | codex `read_frame` 把**部分前缀当 EOF** → 静默丢帧 | `probe_framing` [7] |
| 5 | codex 每条 filter 先删后加，但**没有旧 helper 清理** | `helper_materialization.rs`（未读到清理逻辑） |
| 6 | DSH 的 `withPathLock` 是进程内锁，挡不住跨进程 ACL 竞态 | `acl.ts:93` |
| 7 | DSH 无读限制、无网络、无账号隔离 | `packages/sandbox/**` |
| 8 | **我方 A8 缺口**：ACL 授权路径不持久化 → 卸载无法撤销（U1 暴露） | 已回填 A8 §九 |

### 8.7 我方对两家的改进（每条都有依据）

| 改进 | 针对 | 依据 |
|---|---|---|
| A10 检查**每一级**父目录 | codex 只查最终组件 | `probe_reparse` 实测父链缺口 |
| A11 判据 = 「所有者是我们 **或** 可信」 | codex 的 shadow-check 会拒绝正常用户目录 | `probe_sid` |
| A12 装配期词法早拒 | codex 只在加 ACE 时验 | —— |
| A9 按路径加锁而非全局锁 | codex 一个全局 `Local\CodexSandboxReadAcl` | `probe_mutex` |
| A6 加 `max_paths` 上限 | codex 无上限 | —— |
| **I2 默认机器级 + 可配用户级** | codex 只有机器级 | 「跨完整性级别可用」本机无法验证 → 保守 |
| **I5 运行时拒绝隐藏 `C:\Users\Default`** | codex 无防护 | `probe_hide_users` 实测可成功隐藏真实用户目录 |
| **S4 写入前脱敏 + 时间戳** | codex 只对 metric tag 脱敏 | `probe_redact` 实测泄露 |
| **H1 freshness 加 SHA-256** | codex 只用 size+mtime | 目标被同大小替换时无法发现 |
| **H2 超时 + leader 也走重建路径** | codex 无限等 + 形态不对称 | `probe_singleflight` |
| **H3 区分干净 EOF 与帧不完整** | codex 静默丢帧 | `probe_framing` [7] |
| **U1 加第 11 步撤 capability SID 的 ACE** | codex 靠删组间接失效 | 我方 capability SID 不依赖组 |
| **W3 用不同 GUID + `debug_assert`** | codex 用自己的 GUID | 防同机互相删规则 |
| **S1 不走 PATH 兜底** | codex 有 PATH 兜底 | 防劫持 → 提权执行任意程序 |

### 8.8 INCONCLUSIVE 汇总（诚实标注，不伪装）

| 项 | 为什么推不出 |
|---|---|
| 容器内建令牌是否失败（Y2） | 本机不在容器内 |
| 提权/非提权能否共享用户级 DPAPI（I2） | 当前会话全未提权 |
| LogonUser 成功路径 + logon type 差异（I3） | 无沙箱账号 |
| UserList 隐藏后能否 LogonUser（I5） | 需真建账号 + 提权 |
| `SEE_MASK_NOASYNC` 是否真的必需（S1） | UAC 无人响应 → 两种都一样阻塞 |
| block-all（只有 User 条件）能否装上（W1） | 需提权 |
| 持久对象是否跨重启保留（W3） | 注册表需管理员 |
| 跨进程双装是否真会发生（H2） | 需两进程同时触发 UAC |
| 同一账号两次 LogonUser 是否不同 LUID（I6） | 无沙箱账号 |
| 关闭 token 后 LUID 是否被回收（I6） | 无沙箱账号 |
| `DeleteProfileW` 在 profile 被加载时（U1） | 无沙箱账号 |
| 命名管道在提权边界的 ACL 要求（H3） | 需提权 + 两进程 |

**这些都不是「跳过」，是「本会话无法验证」——实现阶段（有账号、有提权）必须补测。**

---

---

## 八点九、系统调用层的验证现状（**本项目最重要的诚实标注**）

> 本节由阶段二第 20 项（S1 系统调用层完成）后追加。
> **它不是设计，是对「已实现到什么程度」的如实盘点。**

### 8.9.1 一句话结论

**逻辑层充分验证；只读系统调用真实执行过；写系统调用绝大多数未真实执行。**

### 8.9.2 三个层次的验证强度（实测数据）

| 层次 | 内容 | 验证方式 | 强度 |
|---|---|---|---|
| **逻辑层** | 状态机、判定、转义、差异计算、生命周期 | 448 个单元测试 + 破坏验证 | ✅ **充分** |
| **只读系统调用** | 读 DACL、读文件属性、只读注册表探测、内存 DACL 构造 | **真实执行** | ✅ **已验证** |
| **写系统调用** | 改 DACL、改文件属性、写注册表、提权启动 helper | 逻辑测试（无真实执行） | ⚠️ **未验证** |

### 8.9.3 逐项明细

#### A8-sys（ACL 读写）—— 验证强度**中高**

| 能力 | 状态 | 依据 |
|---|---|---|
| ACE 链表遍历（四个过滤分支） | ✅ **已实现且精确验证** | 内存 DACL 构造 + 9 个精确测试 |
| 读 DACL（GetNamedSecurityInfoW） | ✅ **真实执行过** | 读真实目录 DACL（不需提权） |
| **写 DACL（SetNamedSecurityInfoW）** | ⚠️ **未真实执行** | 需提权 |
| dacl_has_write_allow_for_sid | ✅ 已实现 | 内存 DACL + 真实 DACL 双路径 |
| apply_protected_sddl | ⚠️ **未真实执行**（且曾造成 TEMP 损坏） | 需提权 |

#### I5-sys（注册表 + 文件属性）—— 验证强度**中**

| 能力 | 状态 | 依据 |
|---|---|---|
| 读文件属性（GetFileAttributesW） | ✅ **真实执行过** | 自建目录 |
| 写文件属性（SetFileAttributesW） | ✅ **真实执行过** | 改自建目录的 HIDDEN+SYSTEM 并验证 |
| 读注册表（RegOpenKeyExW + RegQueryValueExW） | ✅ **真实执行过** | 只读探测 UserList |
| **写注册表（RegCreateKeyExW + RegSetValueExW）** | ⚠️ **未真实执行** | 需提权（实测未提权 → 5） |
| **登录页实际效果** | ⚠️ **未验证** | 需注销观察 |

#### S1-sys（提权 helper 启动）—— 验证强度**低**

| 能力 | 状态 | 依据 |
|---|---|---|
| quote_arg 引号转义 | ✅ **完整验证** | 10 个测试 + 破坏验证 9/9 |
| LaunchSpec 参数构造 | ✅ **完整验证** | 9 个测试 + 破坏验证 |
| judge_launch / 用户取消判定 | ✅ **完整验证** | 5 个测试 + 破坏验证 |
| **SHELLEXECUTEINFOW 字段填充** | ⚠️ **未验证** | 编译期检查通过，运行期未验证 |
| **ShellExecuteExW 真实调用** | ⚠️ **从未执行** | 会弹 UAC，阻塞 90+ 秒 |

### 8.9.4 ★★★ 为什么 S1 的验证强度最低

**A8/I5 都有「能安全真实执行」的子集：**
- A8：读 DACL 不需提权；内存 DACL 可精确构造
- I5：读写自建目录的属性不需提权；注册表只读不需提权

**S1 没有任何这样的子集** —— 任何真实启动都会弹出 UAC 并阻塞调用线程
（实测 probe_shellexecute：consent.exe 出现 → 90 秒未返回）。

**→ 本项的真实路径只能靠「逐行对照源码 + 参数构造测试 + 判定逻辑测试」间接保障。**

### 8.9.5 ★★★ 落地前必须做的一次验证（需人工配合）

```text
1. 构建 jlc-windows-sandbox-setup.exe，放在 jlc-sandbox.exe 同目录
2. 触发安装流程
3. 人工点击 UAC 的「是」
4. 观察：helper 是否启动、是否以管理员运行、退出码是否正确
5. 再触发一次，点击「否」
6. 观察：是否报告「用户取消」而非「安装失败」
7. 确认无残留 consent.exe
```

**这 7 步无法自动化**（UAC 是安全边界，不能脚本化点击）。

### 8.9.6 ★★ 具体的未验证风险清单

| # | 风险 | 影响 |
|---|---|---|
| 1 | SetNamedSecurityInfoW 的真实行为 | 若失败 → 沙箱进程无权限 → 命令失败 |
| 2 | RegCreateKeyExW/RegSetValueExW 的真实行为 | 若失败 → 登录页显示沙箱账号（仅美观问题） |
| 3 | ShellExecuteExW 的 lpVerb/lpFile/lpParameters | 若类型/生命周期错 → helper 启动失败 |
| 4 | 保护 ACL（D:P）对 marker 文件的真实效果 | 若无效 → marker 可能被普通用户改 |
| 5 | DPAPI 跨完整性级别（提权↔非提权） | 若不可用 → **整个提权路径崩溃** |
| 6 | UserList 隐藏后能否 LogonUser | 若影响登录 → 账号隔离失效 |

### 8.9.7 ★★★ 与「已完成」的关系

**阶段二的「实现」完成度与「验证」完成度是两个不同的数字：**

| 维度 | 数字 |
|---|---|
| **已实现的能力**（含逻辑层 + 系统调用层） | 20 项 |
| **已验证可用于生产** | **0 项**（因为写系统调用从未真实执行） |
| **逻辑层已验证** | 20 项中的全部 |
| **只读系统调用已验证** | A8 / I5 |

**→ 本项目的产出是「经得起源码对照与破坏验证的实现」，
不是「可直接上线的产品」。**

**→ 这个区别必须明确，不能因为测试数多就声称「可用」。**

## 九、阶段二（开发 loop）计划

### 9.1 实现顺序 = `arch.json` 的拓扑序

```text
第 0 层：A10 → A11 → A12 → A6 → A9 → I1 → P3 → P4
第 1 层：A7 → A8 → I2 → I4 → I5 → S1 → Y2 → Y3
第 2 层：W1 → S4 → I3 → H1 → (S2 由 H2 覆盖)
第 3 层：H2 → I6 → U1 → (W2 由 W1 覆盖)
第 4 层：W3 → H3
```

### 9.2 每一步的必做项（来自目标约束）

1. **写实现** —— 逐行对照 codex/DSH 源码，不简化
2. **写单测** —— 覆盖实测过的边界
3. **破坏验证** —— 证明测试能抓到回归（不是"跑通了"）
4. **构建产物检查** —— `cargo build --release` + 产物存在性
5. **`.loop/log` 记录**
6. **`state.json` 更新**
7. **提交**

### 9.3 实现阶段必须补测的 INCONCLUSIVE

一旦 I1 落地（有沙箱账号），立刻补测：
- I2：提权/非提权共享用户级 DPAPI
- I3：LogonUser 成功路径 + INTERACTIVE vs BATCH
- I5：UserList 隐藏后能否 LogonUser
- I6：两次 LogonUser 的 LUID 是否不同；关闭 token 后是否回收
- U1：`DeleteProfileW` 在 profile 被加载时

一旦 S1 落地（有提权 helper），立刻补测：
- S1：`SEE_MASK_NOASYNC` 是否真的必需
- W1：block-all filter 能否装上
- W3：持久对象是否跨重启保留
- H3：命名管道在提权边界的 ACL 要求
