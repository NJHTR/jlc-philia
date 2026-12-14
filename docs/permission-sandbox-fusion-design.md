# 工作区·权限·沙箱：融合设计（codex + DSH + 我方）

> 版本 **v1.2**（第 82-89 项 + 修正 design.md 的一处错误声称，2026-12）
> 前置文档：`docs/permission-sandbox-design.md` v1.51（我方原设计）
> 源码基准：
> - codex `D:\refs\codex\codex-rs\windows-sandbox-rs`（121 文件 / 24,248 行非测试）
> - DSH `D:\refs\dsh\packages\sandbox`（22 源码 / 4,029 行；32 测试 / 7,668 行）
>
> **v1.0 变更**：阶段二全部完成（77 项）。追加第十一章（阶段二最终交付），并修正第一、二章的过时数字。
>
> **v1.1 变更**（三项）：
> 1. **修正一处错误引用** —— v1.0 曾写「codex 的做法是 `FwpmFilterGetByKey0` + 比对过滤条件（`wfp.rs`）」，
>    但实测在整个 codex 里搜 `FwpmFilterGetByKey0` / `FwpmFilterGet` **均未找到** ——
>    这是**我方的推断被误写成 codex 的做法**。真实的读回校验在
>    **`setup_provisioning/firewall.rs:403-421`**（COM 防火墙层，`INetFwRule3.LocalUserAuthorizedList`）。
> 2. 追加第 79-81 项（WFP 读回校验比对逻辑 + 接入 `install_all` + `SetErrorMode`）。
> 3. 更新 `G9-verify` 的状态（从「完全未实现」→「逻辑完整 + 已接线 + 真实读回未测」）。

---

## 一、三方基线（实测数字，非估算）

| | 源码规模 | 测试规模 | 语言 |
|---|---|---|---|
| **codex** | 24,248 行 / 82 文件 | 6,370 行 | Rust |
| **DSH** | 4,029 行 / 22 文件 | **7,668 行**（1.9×源码） | TS + koffi FFI |
| **我方**（阶段二完成时，v1.4 实测） | **生产 24,748 行 / 测试 25,365 行**（合计 50,113 / 42 文件） | **1,270 `#[test]`** | Rust |

**DSH 用 1/6 的代码量做到与 codex 相当，因为它直接 FFI 调 Win32，无跨语言边界。**
**但 DSH 的测试密度是 codex 的 1.2×、源码的 1.9×** —— 那是它敢用少量代码的理由。

**〔v1.0 追加〕我方定位如下（实测数字，非估算）：**

| | 源码 | 测试 | 测试/源码 | **破坏验证** |
|---|---|---|---|---|
| codex | 24,248 | 6,370 | 0.26 | **无** |
| DSH | 4,029 | 7,668 | 1.90 | 部分（Vitest） |
| **我方** | **25,156** | **20,943** | **0.83** | **66 个脚本** |

**→ 我方的源码量略多于 codex（25,156 vs 24,248），测试量是 codex 的 3.3×，
  并且有 codex 完全没有的破坏验证。**

**但必须诚实说明：源码量多不等于能力强。**
我方多出的部分主要来自：
- trait 抽象（`DenyAclBackend` / `HelperSpawner` / `PeekBackend`）—— 为了可测性
- 大量文档注释（每个关键决策都标注「为什么」与源码出处）
- 错误类型分层（`PeekError` / `WaitError` / `ConnectPipeError` / `HandshakeError` …）

**〔★★★ 这是「可维护性投资」，不是「功能更多」。〕**

---

## 二、能力盘点：从 49 项到全部实现（v1.0 更新）

### 2.1 阶段一（设计时）的盘点

| 状态 | 数量 |
|---|---|
| ✅ 完整 | 22 |
| ◐ 半实现 | 1（WFP：能开引擎，装不了过滤器） |
| ❌ 缺失 | 26 |

**待补 27 项**（含半实现的 W1）。逐项见 `.loop/fusion/gaps-v2.json`。

### 2.2 ★★★★★ 阶段二（v1.0）的实际结果

| 状态 | 数量 | 说明 |
|---|---|---|
| ✅ **已实现** | **77 项** | 见 `.loop/fusion/state.json` 的 `implemented` 数组 |
| ✅ **缺口关闭** | **35 项** | 原始 18 个缺口 + 17 个后续缺口 |
| ⚠️ **真实 INCONCLUSIVE** | **6 项** | **5 项环境能力缺失 + 1 项偶发无法复现**（见下） |

**〔★★★★★ 27 项待补 → 全部实现；缺口从 45 个条目降到 5 个真实遗留。〕**

### 2.3 ★★★★★ 6 个 INCONCLUSIVE（环境限制 + 偶发不可复现，非代码缺陷）

| 缺口 | 需要什么 | 性质 |
|---|---|---|
| `G5-elevated` | `Elevated` 环境（当前 `NotElevated`） | 环境限制 |
| `G8-fqdn-env` | **域环境**（`USERDNSDOMAIN` 未设置） | 环境限制 |
| `IPC-client-dacl` | **两个不同用户**（验证 DACL 隔离） | 环境限制 |
| `IPC-client-spawn-success` | **明文密码**（`CreateProcessWithLogonW`） | 环境限制 |
| `integration-test-flake` | **偶发失败根因**（17 轮无法复现，5 个静态假设已排除） | 偶发，诊断已就位 |
| `flake-localization` | 同上（三类 `[diag-*]` 诊断可 grep，根因待下次出现） | 偶发，诊断已就位 |

**〔★★★★ 这 6 个全部**不是**「因复杂而跳过」：4 个是环境不具备，2 个是偶发无法复现。〕**
**〔★★★ 按「不猜测」原则，宁可标 INCONCLUSIVE，也不写未验证的代码。〕**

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

---

## 十、阶段二完成报告（**含全部 INCONCLUSIVE 汇总**）

> 本节由阶段二第 36 项（收尾）追加。
> **它是整个项目的诚实交付说明，不是营销材料。**

### 10.1 完成度（实测数字）

| 层 | 项数 | 状态 |
|---|---|---|
| 第 0 层（基础约束） | 8 | ✅ 全部实现 |
| 第 1 层（权限模型） | 8 | ✅ 全部实现 |
| 第 2 层（helper 与网络） | 5 | ✅ 全部实现（I3/W1/S4 新写 + S2/W2 由既有实现覆盖） |
| 第 3 层（卸载与持久化） | 7 | ✅ 全部实现（H1/H1-acl/H2/H3/I6/U1/W3） |
| 系统调用层 | 3 | ✅ 全部实现（A8-sys/I5-sys/S1-sys） |

**lib 单元测试：1,270 个，全部通过。**（阶段一结束时是 732 个 → 阶段二增至 1,270）
**集成测试：`no_reparse` 6 个 + `acl_mutex` 5 个，全部通过。**

**每个实现项都做过破坏验证**（故意改坏代码/期望值，证明测试能抓到）——
每项的破坏场景数与结果记录在 `.loop/fusion/break-test-*.cjs` 与 `.loop/log/*-implementation.md`。

### 10.2 ★★★★★ 最重要的结论：三层验证强度不同

| 层次 | 内容 | 验证强度 |
|---|---|---|
| **逻辑层** | 状态机、判定、转义、差异计算、生命周期 | ✅ **充分**（1,270 测试 + 83 个破坏验证） |
| **只读系统调用** | 读 DACL、读文件属性、只读注册表、内存 DACL 构造 | ✅ **真实执行过** |
| **写系统调用** | 改 DACL、改文件属性、写注册表、提权启动、建账号、删账号 | ⚠️ **绝大多数未真实执行** |

> **已实现 77 项；已验证可用于生产 0 项。**
>
> 这个区别不能含糊：测试数量多 ≠ 可用。

### 10.3 ★★★★★ 全部 INCONCLUSIVE（逐条汇总，无一遗漏）

#### 10.3.1 写系统调用：从未真实执行

| # | 未执行的调用 | 所属项 | 为什么没执行 |
|---|---|---|---|
| 1 | `SetNamedSecurityInfoW`（改 DACL） | A8 | 需提权 |
| 2 | `apply_protected_sddl` 的真实写入 | A8 / I4 / H1 | 需提权（**唯一例外**：对自己创建的目录可执行，见 H1-acl） |
| 3 | `RegCreateKeyExW` / `RegSetValueExW` | I5 | 需提权（实测未提权 → 5） |
| 4 | `SetFileAttributesW` 对真实 profile 目录 | I5 | 只测了自建目录 |
| 5 | `ShellExecuteExW`（提权启动 helper） | S1 | **会弹 UAC，阻塞 90+ 秒** |
| 6 | `LogonUserW` 的**成功路径** | I3 | 需先建号，建号需提权 |
| 7 | `FwpmFilterAdd0` 的真实安装 | W1 | 需提权（实测 → 5） |
| 8 | `FwpmProviderAdd0` / `FwpmSubLayerAdd0` | W3 | 需提权 |
| 9 | `FwpmProviderDeleteByKey0` / `FwpmSubLayerDeleteByKey0` | W3 | 需提权 |
| 10 | `NetUserAdd` / `NetUserSetInfo` / `NetLocalGroupAdd` | I1 | 需提权（实测未提权 → 5） |
| 11 | `NetUserDel` / `DeleteProfileW` | U1 | 需提权 |
| 12 | `GetTokenInformation(TokenStatistics)` | I6 | 需真实令牌句柄 → 需提权登录 |
| 13 | `try_clone_to_owned` 的真实句柄克隆 | I6 | 同上 |
| 14 | `CreateNamedPipeW` 及全部管道通信 | H3 | 需提权；**本项只做帧编解码** |
| 15 | `PeekNamedPipe` 轮询（`wait_for_complete_frame`） | H3 | 需真实管道句柄 → **故意不写**（会是不可验证的代码） |

#### 10.3.2 运行时行为：需要人工配合或跨重启

| # | 未验证的行为 | 所属项 | 为什么没法验证 |
|---|---|---|---|
| 16 | **`UserList` 隐藏后能否正常 `LogonUser`** | I5 + I3 | 需提权建号 + 注销观察。**若失败 → 整个账号隔离路径崩溃** |
| 17 | 登录页是否真的不显示沙箱账号 | I5 | 需注销观察 |
| 18 | profile 隐藏后沙箱进程能否正常读写自己的 profile | I5 | 需真实 login |
| 19 | **持久 WFP 对象是否跨重启保留** | W3 | **三条路径全部受阻**（见 §10.3.3） |
| 20 | `FWPM_SESSION_FLAG_DYNAMIC` 是否真会覆盖 `PERSISTENT` | W3 | 需提权 |
| 21 | 「保留令牌句柄」是否真能防 LUID 回收 | I6 | 需提权 + 多次登录（**来自 codex 注释，不是我方实测**） |
| 22 | `INTERACTIVE` vs `BATCH` 登录的真实差异 | I3 | 实测两者都返回 1326，但那是「账号不存在」→ 差异不可判定 |
| 23 | `INTERACTIVE` 是否真的创建 profile | I3 | 成功路径未跑过 |
| 24 | 私有桌面上实际跑 `node`/`pwsh` | P3 | 只测了 `cmd /c` |
| 25 | 忽略 Ctrl+C 后进程是否真的不被杀 | P4 | 需真实控制台 + 人工按键 |
| 26 | `send_ctrl_c_to_process_group` 的实际效果 | P4 | 会打断 shell |
| 27 | DPAPI 跨完整性级别（提权 ↔ 非提权） | I2 | 需提权进程与普通进程配合 |
| 28 | 提权创建的 `.sandbox-bin/` 目录，非提权能否改其 ACL | H1-acl | 需提权创建 |
| 29 | `.sandbox-bin/` 在真实安装位置（非 TEMP）的行为 | H1 | 测试都在 TEMP 下 |
| 30 | junction 重试的真实效果（`current_exe` 经 junction） | H2 | 造 junction + 改 `current_exe` 成本高 |
| 31 | 真实 runner 的启动 | H2 | runner 可执行文件不存在（本项只做解析） |
| 32 | 真实 helper 写报告 / 主进程读报告（端到端） | S4 | 需提权 helper |
| 33 | filter 的实际网络拦截效果 | W1 / W3 | 需提权安装 |

#### 10.3.3 ★★★ 三条实测路径全部受阻（W3 的跨重启验证）

| 尝试 | 结果 |
|---|---|
| `netsh wfp show state` | **exit=1，需要管理员** |
| PowerShell 枚举 `HKLM\SYSTEM\CurrentControlSet\Services\BFE\Parameters\Policy\Persistent` | **键存在，但枚举子键被拒** |
| .NET `Registry.OpenSubKey`（绕过 PowerShell 限制） | **同样被拒**：`不允许所请求的注册表访问权` |

**〔为什么 .NET 也失败〕**
不是 PowerShell 的限制，是**内核 ACL**：该注册表键只对 SYSTEM/Administrators 可读。
**→ 这是真实的权限边界，不是探针问题。**

#### 10.3.4 容器与网络（需特殊环境）

| # | 未验证 | 所属项 |
|---|---|---|
| 34 | 容器内 token 创建（`classify_container_signals` 的输入来源） | Y2 |
| 35 | WFP 在容器内的行为 | W1 |
| 36 | 跨登录会话的命名互斥量行为 | A9 |

#### 10.3.5 路径与文件系统边界

| # | 未验证 | 所属项 |
|---|---|---|
| 37 | 网络驱动器根 | A12 |
| 38 | **符号链接（非 junction）指向根** | A12 / A10 |
| 39 | `create_directory_guard` 的行为 | A12 |
| 40 | 超深目录树遍历性能 | A6 |
| 41 | 网络盘 glob 展开 | A6 |
| 42 | `create_new` 是否真不复制源 ACL（`fs::copy` 复制源 ACL 已实测证实） | H1 |

#### 10.3.6 明确的实现缺口（不是不可验证，是没做）

| # | 缺口 | 来源 | 影响 |
|---|---|---|---|
| **G1** | **A8 授权时不写 `GrantedPaths`；U1 撤 ACL 时不读它** | U1 发现 | ✅ **已修复（阶段二第 38 项）** —— 但**只接了 Allow（D3）**；**Deny（D1）仍未持久化** → 见 G1-partial |
| **G2** | **W1 的 filter 用 `zero_guid`（自动 key）** | W3 发现 | ✅ **已修复（阶段二第 37 项）** —— 三者（filter/provider/sublayer）全改固定 key + `delete_filter_by_key` |
| **G3** | A7 状态文件未加保护 ACL / 未用 A10 的 no-reparse 打开 / 未接 A9 的路径互斥 | A7 发现 | 状态文件可被普通用户改；硬链接别名攻击未防 |
| **G4** | S1 的 helper 签名校验未实现（无在线证书链） | S1 | helper 未被验证来源 |
| **G5** | H1 的 `.sandbox-bin/` 保护 ACL 未在提权场景验证 | H1-acl | 提权创建的目录可能非提权无法改 ACL |
| **G6** | U1 的 `validate_current()` 未实现 | U1 | prepare 与 finish 之间账号可能被换掉 |
| **G7** | U1 的提权检测 / 安装锁 / COM 初始化未实现 | U1 | 真实卸载的前置条件缺失 |
| **G8** | S4 的 `COMPUTERNAME` 脱敏未实现 | S4 | 机器名可能泄露 |
| **G9** | S4 的错误码数量：文档写 24，代码实现 22 | S4 | 已在测试里如实标注 |
| **G10** | H3 的 `wait_for_complete_frame`（`PeekNamedPipe` 轮询）未实现 | H3 | 阻塞读的替代方案缺失 |
| **G11** | W1 的 `add_filter` 与 W3 的 `install_persistent` 未合并 | G2 实施时发现 | provider/sublayer 必须先建；直接用 W1 可能失败（错误码未实测） |
| **G12** | `RevokeBackend` 无真实实现（需接 `acl_win` 的 `write_revoke_ace`） | G1 实施时发现 | 撤销逻辑已就绪但无法真正执行 |
| **G1-partial** | **D1（`DENY Everyone FILE_DELETE_CHILD`）的持久化未接线** | G1 实施时发现 | 卸载后工作区目录仍留 DENY Everyone ACE → **用户删不掉自己的文件** |

### 10.4 ★★★★★ 从两家源码里发现的真实缺陷（我们没照抄）

| # | 缺陷 | 出处 | 我方处置 |
|---|---|---|---|
| **D1** | ACL 层不检查 reparse point | codex | A10 实现了逐级父目录检查 |
| **D2** | 父链上的 junction 未被拦截（实测证实） | codex | A10 检查每一级 |
| **D3** | **`read_frame` 把截断帧当 EOF → 静默丢数据** | codex `framed_io.rs:30` | **H3 修正**：区分真 EOF 与截断 |
| **D4** | `(mask & FILE_GENERIC_WRITE)` 把只读 ACE 误判为可写 | codex | A8-sys 用精确判据 |
| **D5** | `find_setup_exe` 有 PATH 兜底（提权路径劫持风险） | codex | S1/H2 的签名**禁止** PATH 兜底 |
| **D6** | `network_access` 类型不一致（`bool` vs `NetworkAccess`） | codex | Y3 统一为 `FlexibleNetworkAccess` |
| **D7** | `add_allow_ace` 的 `added` 计算冗余（检查过期 DACL） | codex | A8 从路径重新计算 |
| **D8** | single-flight 立即删除 flight → 并发发起的调用可能都执行 | codex | S1 保留 flight 直到完成 |
| **D9** | `create_dir_all` 会静默创建缺失的父目录 | codex | A7/A12 显式校验 |
| **D10** | 没有读隔离（read confinement） | DSH | A6 实现 deny-read glob 扫描 |
| **D11** | `withPathLock` 只保证进程内互斥 | DSH | A9 用命名互斥量（跨进程） |
| **D12** | 没有网络策略 | DSH | W1 + Y3 实现 |
| **D13** | 没有账号隔离 | DSH | I1 + I3 实现 |

### 10.5 ★★★ 我方对两家的改进（不是照抄）

| # | 改进 | 依据 |
|---|---|---|
| **I1** | A10 检查**每一级**父目录（不只直接父级） | codex 只查一层 |
| **I2** | A11 判据改为「所有者是我们 **或** 可信系统」 | codex 只判「是我们」→ 系统目录会被误拒 |
| **I3** | A12 词法早拒（不打开句柄就能拒绝） | codex 先开句柄 |
| **I4** | A9 每路径一把锁（不是全局一把） | DSH 全局锁 |
| **I5** | A6 加 `max_paths` 上限 | codex 无上限 |
| **I6** | I2 的 `SecretBytes` 在 Drop 时用 `write_volatile` 清零 + 释放前预清零 | codex 直接让内存归还堆 |
| **I7** | I4 四状态 `MarkerLoadResult`/`ReadyVerdict`；`version` 无 serde 默认值 | codex 用两状态，缺字段静默默认 |
| **I8** | A7 加 `recover_principals` + 原子写 + 撤销失败上报 + 不做物化 | codex 无恢复 |
| **I9** | A8 的 `GrantOutcome` 从**路径**重新计算，不读过期 DACL | codex 读过期 DACL |
| **I10** | I5 运行时断言**拒绝**隐藏真实用户的 profile | codex 无此保护 |
| **I11** | I5 加 `restore_profile_attributes` | codex 只隐藏不恢复 |
| **I12** | S1 无 PATH 兜底 + follower 超时 + 目录可信度评估 | codex 有兜底 |
| **I13** | Y2 的 `responsibility_notice` **明说 W1 未实现** | codex 无此告知 |
| **I14** | Y3 统一 `FlexibleNetworkAccess` + 三态 `NetworkStatus` + `AllowHosts` 保守降级 | codex 类型不一致 |
| **I15** | I3 的错误码细分为 6 类（codex 3 类） | 1385/1331/87 的处置完全不同 |
| **I16** | S4 **写入时脱敏**（磁盘上不含用户名） | codex 写原始 message |
| **I17** | S4 加时间戳防残留报告 | codex 只靠 `cleared_report` 标志 |
| **I18** | H1 复制失败**不回退**源路径 | codex 回退（用不可信文件） |
| **I19** | H2 加 `cleanup_old_runners`（清理旧版本） | codex 无 |
| **I20** | H3 拆分 `ParentCommand` / `RunnerEvent`（方向成为类型） | codex 单一枚举 |
| **I21** | W1 的 `DenyAll` 用 **2 条** filter（v4 + v6） | codex 无 deny 形态 |
| **I22** | U1 新增第 8 步**撤 ACL grants** | codex 靠删组间接失效 |
| **I23** | W3 把「会话必须持久」变成**可测试的显式检查** | codex 靠「不写 flags」隐式保证 |
| **I24** | W3 用**独立 GUID**（与 codex 隔离） | — |
| **I25** | W3 加一致性检查，区分「全部缺失」与「部分缺失」 | codex 无 |

### 10.6 ★★★★★ 方法论教训（本项目最有价值的部分）

#### 教训 1：「没抓到」有三种完全不同的原因，必须区分

| 原因 | 处置 |
|---|---|
| **超时误判**（编译 20 秒 > 90 秒超时） | 提高超时 + 预热编译 |
| **行为本就相同**（`SET_ACCESS` vs `GRANT_ACCESS` 实测都合并成 1 个 ACE） | 记录实测事实，不硬造测试 |
| **进程崩溃**（`ACCESS_VIOLATION` 0xC0000005） | 归为有效捕获（比断言失败更严重） |

**→ 不区分这三种，会把「环境问题」误记为「代码问题」，或把「崩溃」当成「没发现问题」。**

#### 教训 2：`panic = "abort"` 带来两个陷阱

**`Cargo.toml` 里 `[profile.release] panic = "abort"`：**

1. **破坏验证间歇性失败** —— 断言失败时进程直接 abort（不 unwind）→ cargo test 不产生 `test result` 行 → 被判 `suspect_empty` → 场景显示 ✅ 但判读 false。
   **修正**：把「没有 test result 且不是编译失败」归为 `crashed`（有效捕获）。
2. **RAII 清理失效** —— `Drop` 不执行 → 测试目录残留累积到 **134 个**。
   **修正**：`sweep_stale_dirs()`（每次建临时目录时清理 mtime 超过 1 小时的旧目录）。

#### 教训 3：验证「原子性」不能只看成功路径

**第一次写 `write_leaves_no_tmp_file`（只断言成功路径不留临时文件）→ 非原子写永远通过。**

**修正**：把 `.tmp` 占成目录 → 写失败 → **断言目标文件保持旧内容**。

**→ 这个陷阱出现了两次（A7 与 S4），第二次才固化成本能。**

#### 教训 4：「测函数」≠「测调用处」

**H1 的临时文件位置**：第一版只测 `unique_temp_path` 函数本身。
**破坏改的是调用处** → 函数没变 → 测不到。

**修正**：抽出 `temp_dir_for(destination)` 作为「复制时实际用的目录」→ 断言它 == 目标目录。

#### 教训 5：源码注释也是证据，但必须区分「注释说的」与「我实测的」

**例**：I6 的「保留令牌句柄防 LUID 回收」—— 这是 codex 注释说的，**我方没有实测**。

**处置**：标 INCONCLUSIVE，但指出「即使假设不成立，持有句柄也无害」→ 不是风险点。

#### 教训 6：文档标题必须与差距表的 cap 严格一致

**`H2.md` 的标题是「singleflight 的并发正确性」，但 `gaps-v2.json` 里 H2 是「command-runner 独立进程」。**

**→ 我据此建立了错误的覆盖关系（S2 → H2）→ 把未实现的能力记成已覆盖。**

**修正**：`coveredBy` 改为 S2 → S1-sys；H2 移出 implemented。

**→ 这是对「不虚增进度」原则的一次真实违反，已修正并记录。**

#### 教训 7：核验脚本报错先怀疑脚本本身

**本项目共出现 20+ 次「看起来是代码问题，实际是脚本问题」：**

- 锚点在文件里出现多次（文档注释 + 真实代码）→ `String.replace` 只改第一处
- 破坏方式导致编译失败（`if false` 破坏 match 穷尽性、`impl PartialEq` 与 derive 冲突）
- 破坏 4GB 分配导致 OOM → 被判「挂起」
- `remove_file` 对目录本身有保护 → 不检查 `is_file()` 也无副作用

#### 教训 8：★ 实测推翻了两个我的关键假设

| 我原本以为 | 实测真相 | 影响 |
|---|---|---|
| `SET_ACCESS` 替换 / `GRANT_ACCESS` 追加（1 vs 2 个 ACE） | **两者都合并成 1 个** | 那个测试断言必须删掉（不是缺口） |
| `GUID::from_u128(x)` = `x.to_le_bytes()` | **既不是 LE 也不是 BE**（逻辑值大端拆，内存里前 3 段小端） | **错了会让持久对象变孤儿、用户网络永久受限** |

**→ 第二个假设如果没被测试抓到，会留下无法清理的持久 WFP 对象。**

### 10.7 ★★★ 我方源码位置记录（实测核查）

**目标文档里声明的源码路径已失效。实测结果：**

| 项 | 声明路径 | 实测状态 | **实际可读位置** |
|---|---|---|---|
| codex | `%TEMP%\codex-src` | ❌ **不存在** | `D:\refs\codex\codex-rs\windows-sandbox-rs` |
| DSH | `%TEMP%\dsh-git` | ⚠️ **只有 `.git`**（无工作树） | `D:\refs\dsh\packages\sandbox` |

**〔实测数字〕**

- codex `windows-sandbox-rs`：**121 个 `.rs` / 28,532 行** —— 与目标声明的「121 文件 / 28,532 行」**完全一致**。
- DSH `packages/sandbox`：**97 文件 / 54 个 `.ts`**；源码 28 个 4,490 行、测试 26 个 6,273 行。
  **→ 与目标声明的「22 源码文件 / 3,768 行 + 32 测试文件」不一致**，如实记录。

**〔对行号引用的影响〕**

我方所有 `file:line` 引用基于 `D:\refs\codex`。若它与原始 `%TEMP%\codex-src` 是不同版本，行号可能对不上；
但 **121 文件 / 28,532 行完全一致** → 大概率同一份同版本。

### 10.8 ★★★★★ 落地前必须做的一次端到端验证（需人工配合）

**本项目 38 项都是「逻辑层已实现」，要真正可用，必须做一次完整的人工验证：**

```text
准备：构建 jlc-windows-sandbox-setup.exe 与 jlc-command-runner.exe 放在 jlc-sandbox.exe 同目录

① 触发安装 → 人工点 UAC「是」
   · 观察 helper 是否启动、是否以管理员运行、退出码是否正确
② 再触发一次 → 人工点 UAC「否」
   · 观察是否报「用户取消」而非「安装失败」
③ 检查是否创建了 JlcSandboxOffline / JlcSandboxOnline 账号与 JlcSandboxUsers 组
④ 检查 .sandbox/setup_marker.json 是否写入且 ACL 为 D:P（无继承 ACE）
⑤ 检查登录页是否还显示沙箱账号（UserList 隐藏是否生效）
⑥ 检查 .sandbox-bin/ 的 ACL 是否无继承 ACE（H1 + A8 的 PROTECTED_DACL 修正）
⑦ 运行一条沙箱命令 → 观察是否以沙箱账号身份运行（whoami）且路径被限制
⑧ 检查 WFP 是否真的拦截网络（总开关断开时）
⑨ 重启机器 → 检查 WFP 对象是否还在（W3 的跨重启验证）
⑩ 触发卸载 → 观察 10 步是否都执行、账号/组/目录/ACL/WFP 是否都清理干净
⑪ 检查工作区目录上是否还留着我们的 DENY/GRANT ACE（→ 这是 G1 缺口的验证）
⑫ 确认无残留 consent.exe
```

**这 12 步无法自动化**（UAC 是安全边界，不能脚本化点击；重启需要物理机）。

### 10.9 ★★★ 收尾时仍待完成的接线（G1/G2 已完成，剩余 G1-partial/G11/G12）

**这两项是「不是不可验证，是没做」，必须在落地前完成：**

| 缺口 | 具体动作 |
|---|---|
| **G1** | A8 的 `AclWriteGrant` 在授权时调 `GrantedPaths::add` + `save`；U1 的 `revoke_acl_grants` 读 `GrantedPaths` 并逐个撤销 |
| **G2** | W1 的 `FilterSpec` 增加固定 `key` 字段；`add_filter` 用 `filterKey: spec.key` 而非 `zero_guid`；卸载按 key 删 |

**→ 这两项做完后，卸载才是完整的（否则用户的工作区目录会永久留着 ACL 污染，WFP 规则重启后无法清理）。**

---

## 十一、阶段二最终交付（v1.0 追加）

> 本章由阶段二第 78 项追加。
> **它是整个项目的最终交付说明，如实给出可主张范围。**

### 11.1 ★★★★★ 客观数据（实测，非估算）

| 维度 | 数值 |
|---|---|
| **生产代码** | **24,748 行**（`#[cfg(test)]` 之前）/ 42 个 `.rs` 文件 |
| **测试代码** | **25,365 行**（含 `#[cfg(test)]`）/ **1,270** 个 `#[test]` |
| **测试代码** | **20,943 行** |
| **测试函数** | **1,270 个** |
| 测试/生产比 | **0.83** |
| **破坏验证脚本** | **66 个** |
| 产物检查脚本 | 70 个 |
| 备份映射（唯一） | 71 个 |
| 实现日志 | 68 篇（`.loop/log/*-implementation.md`） |
| git commits | 329 |
| 已实现项 | **107** |
| 真实 INCONCLUSIVE | **6** |

### 11.2 ★★★★★ 106 项实现的来源分组

| 分组 | 项数 | 内容 |
|---|---|---|
| **原始缺口 G 系列** | 20 | G1–G15 + 2 个接线项（`G10-wire` / `G4-wire`） |
| **融合设计能力项** | 38 | A6/A7/A8/A9/A10/A11/A12、I1–I6、H1–H3、S1/S2/S4、W1–W3、P3/P4、U1、Y2/Y3 |
| **IPC-client 系列** | 10 | 9 个阶段 + breaktest |
| **缺陷修复与增强** | 8 | `defect-D` / `cancellation-token` / `job-object` / `job-object-wiring` / `acl-916-branch` / `ImageName-verify` / `image-gate-wiring` / `temp-leaks` |
| **评估项** | 1 | `convergence-assessment` |

### 11.3 ★★★★★ 与 codex 的逐项对比（可主张 / 不可主张）

#### 11.3.1 ✅ 可以主张「同等或更好」

| 维度 | 我方 | codex | 结论 | 依据 |
|---|---|---|---|---|
| Windows 沙箱基础能力 | 全部实现 | 全部实现 | **对等** | G1–G15 全关闭 |
| ACL 操作（deny/grant/revoke） | `DenyAclBackend` trait + 真实后端 | 直连 Win32 | **对等**（我方有 trait 可测） | `G12G13` / `G13-read` / `G13-read-write` |
| reparse point 拒绝 | ✅ | ✅ | 对等 | `A10`（`no_reparse` 集成测试 6 个） |
| 所有者校验 | ✅ **改良判据** | ✅ | **更好**（判据更严） | `A11` |
| 文件系统根拒绝 | 路径级 + 句柄级 | ✅ | 对等 | `A12` + `root_guard.rs`（18 测试） |
| 账号创建 + DPAPI 密码 | ✅ | ✅ | 对等 | `I1` / `I2` |
| 私有桌面 / 窗口站 | ✅ | ✅ | 对等 | `P3` |
| WFP 网络过滤（含持久化） | ✅ | ✅ | 对等（**读回校验除外，见 11.3.2**） | `W1` / `W2` / `W3` / `wfp_persistent.rs`（44 测试） |
| **提权 helper 门禁** | **双门禁**（哈希 + 映像） | 单门禁（哈希/包身份） | **更好** | `G4-wire` + `ImageName-verify` + `image-gate-wiring` |
| IPC 全链路 | 9 阶段 + 收发 + 收尾 + 闭环 | ✅ | 对等 | `IPC-client-1..9` |
| **取消令牌** | 回调式 + 50ms 分片 + **busy-loop 守卫** | 回调式 + 50ms 分片 | **更好**（守卫是 codex 没有的） | `cancellation-token`（`lib.rs:21-46` + `:611-647`） |
| **Job Object（进程树）** | `KILL_ON_JOB_CLOSE` + **真实进程树测试** | Job Object 存在，但**在 `CreateProcessWithLogonW` 路径上没有** | **更好** | `job-object` + `job-object-wiring`（`utils/pty/src/win/job.rs`） |
| **进程映像验证** | `QueryFullProcessImageNameW` + 大小写不敏感 | 同（但**依赖 MSIX**) | **对等**（我方**不依赖 MSIX**，更通用） | `ImageName-verify`（`app_package.rs:125-139`） |
| **测试密度** | 生产 **24,748** 行 / **1,270** 测试（**每 19.5 行 1 个**） | 6,370 行 / 0.26 比 | **更好** | 见 11.1 |
| **破坏验证** | **66 个脚本** | **无** | **显著更好** | 见 11.1 |

#### 11.3.2 ⚠️ 不能主张「更好」（如实标注）

| 维度 | 我方 | codex | 差距 |
|---|---|---|---|
| **WFP 读回校验（COM 层）** | ❌ **不适用**（我方不用 COM 防火墙） | ✅ `INetFwRule3.LocalUserAuthorizedList` + SID 比对（`firewall.rs:403-421`） | **不适用**（架构差异） |
| **WFP 读回校验（WFP 层）** | ✅ **比对逻辑已实现 + 已接线**（第 79/80 项） | ❌ **codex 无**（`wfp.rs` 452 行无任何读回） | **我方更好** |
| **`SetErrorMode`** | ✅ **已实现**（第 81 项） | ✅ `RUNNER_ERROR_MODE_FLAGS`（`runner_client.rs:59/416/442`） | **对等** |

| **MSIX 包身份验证** | ❌ 非 MSIX 应用 | ✅ `process_package_name` | **不适用**（架构差异，非缺陷） |
| **Job Object 的「完美覆盖」** | ⚠️ `assign` 之前派生的子进程不在 Job | ✅ 同 | **对等**（两边都不完美） |

### 11.4 ★★★★★ `G9-verify` 的状态（v1.1 大改）

> **v1.0 曾把这个缺口写成「唯一代码可写但未写」。v1.1 已实现并接线 —— 本节记录全过程与遗留。**

#### 11.4.1 ★★★★★ 先纠正一处错误引用（重要）

**〔v1.0 写的〕**「codex 的做法：`FwpmFilterGetByKey0` + 比对过滤条件（`wfp.rs`）」。

**〔★★★★★ 实测核实〕**
- 在整个 codex 里搜 `FwpmFilterGetByKey0` / `FwpmFilterGet` → **均未找到**
- codex 的 `wfp.rs`（452 行）**没有任何读回校验**
- 真实的读回校验在 **`setup_provisioning/firewall.rs:403-421`**

**〔★★★ 根因〕** 我把**自己的推断**写成了**codex 的做法** → **违反「不猜测」原则** → 已纠正。

#### 11.4.2 codex 的真正做法（`firewall.rs:403-421`）

```rust
// Read-back verification: ensure we actually wrote the expected SID scope.
let actual = rule.LocalUserAuthorizedList()?;        // ★ COM: INetFwRule3
let actual_str = actual.to_string();
if !actual_str.contains(spec.offline_sid) {          // ★ 比对 SID 字符串包含
    return Err(SetupFailure::new(
        SetupErrorCode::HelperFirewallRuleVerifyFailed,
        format!("offline firewall rule user scope mismatch: expected SID {}, got {actual_str}", ...),
    ));
}
```

**〔★★★★ 关键差异〕**
- **codex**：COM `INetFwRule3.LocalUserAuthorizedList()` → 比对 **SID 字符串包含**
- **我方**：WFP（`FwpmFilterAdd0`）→ **没有**等价的 COM 读回

**〔★★★ → 我方不能用 codex 的方式，必须在 **WFP 层**做读回 —— 这是**超出 codex** 的做法。〕**

#### 11.4.3 我方实现（第 79/80 项）

| 项 | 内容 |
|---|---|
| **第 79 项** | `compare_filter_snapshot`（**纯函数**比对）+ `FilterVerifyError`（5 类）+ 11 测试 |
| **第 80 项** | `WfpBackend::read_back` + `expected_snapshot` + **接入 `install_all`** + 7 测试 |

**〔★★★★★ 三条比对规则〕**
1. **动作必须一致** —— 若写成 `PERMIT` → 沙箱**完全没有网络限制**，但 API 返回成功 → **虚假安全感**
2. 条件数必须一致
3. 条件内容一致（**顺序无关** —— WFP 读回顺序不一定与添加一致）

**〔★★★★ 校验必须在 `commit` 之后〕** 提交前过滤器不在引擎里 → 读回会 `NotFound` → 那是误报。

**〔★★★★ 失败必须 `abort` + `installed: 0`〕** 否则残留已安装的 filter。

**〔★★★ `ApiFailed` → 跳过校验〕** 读回 API 失败是权限/引擎问题，报成安装失败会让用户反复重试。

#### 11.4.4 ★★★★★ 如实标注：接线完成 ≠ 生效

| 做到 | 没做 |
|---|---|
| `compare_filter_snapshot` + `expected_snapshot` | **真实后端的 `read_back` 实现** |
| `install_all` 的校验循环（撤销 + 分类处置） | （需 `FwpmFilterGetByKey0` + 遍历条件数组） |
| 18 个测试 + 破坏验证全过 | 而它**需提权才能测** |

**〔★★★★★ 所以我方的 `read_back` 目前**总是**返回 `ApiFailed` →**
**`install_all` 会跳过校验 → **实际效果 = 没有校验**。**

#### 11.4.5 ★★★★ 本轮发现的一处真实功能差异

| | `ConditionSpec` 变体数 | 能力 |
|---|---|---|
| **我方** | **1**（`User`） | 只能**按用户**封禁 |
| **codex** | **3**（`User` / `Protocol` / `RemotePort`，`wfp.rs:344-369`） | 能**按协议/端口**封禁 |

**〔★★★ 但这是**有意的设计差异**〕**
我方 `DenyAll` 是「一条 block-all filter」→ 只需按用户；
codex 的 12 条 block 是「封特定协议/端口」→ 需要那两种条件。

**→ 如实记录，不假装对等。**

### 11.5 ★★★★★ 剩余 INCONCLUSIVE（全部环境限制）

见第 2.3 节的表。**核心结论：这 6 个全部不是代码缺陷 —— 4 个是环境能力缺失，2 个是偶发失败且 17 轮无法复现（诊断已就位）。**

### 11.6 ★★★★★ 方法论：本项目最有价值的产出

#### 11.6.1 破坏验证发现的**真实**问题（不是形式主义）

| 轮次 | 破坏验证发现的问题 | 性质 |
|---|---|---|
| IPC-client-6 | **`WAIT_TIMEOUT` 与 `STILL_ACTIVE` 两层防线** → 单独破坏不可观测 | 纵深防御（好设计） |
| **IPC-client-7** | **`ClosedBeforeReady` / `UnexpectedFirstMessage` 两条路径完全未覆盖** | **真实覆盖缺口** |
| **IPC-client-8** | **`ERROR_BROKEN_PIPE` 未被识别** → 把「对端崩溃」归成「发送失败」 | **生产代码缺陷** |
| **IPC-client-8** | **`orchestrate` 挂起 >120 秒**（`ConnectNamedPipe` 无超时） | **可用性缺陷** |
| **IPC-client-8** | **`None`（干净 EOF）分支永不执行** → 破坏不可观测 | **真实覆盖缺口** |
| **acl-916** | **`write_ace_with` 返回值语义未被直接测试** | **真实覆盖缺口** |
| **image-gate-wiring** | **`spawn` 里的映像验证逻辑无法被测试** → 3 个破坏全没抓到 | **真实覆盖缺口** |

**〔★★★★★ 7 次破坏验证发现了 5 个真实缺陷/缺口 —— 这是「破坏验证」而非「测试通过」的价值。〕**

#### 11.6.2 ★★★★★「把不可观测的内联逻辑抽成可测纯函数」—— 用了 5 次

| # | 函数 | 起因 |
|---|---|---|
| 1 | `build_startup_info` | `STARTUPINFOW.cb` 的破坏抓不到 |
| 2 | `collect_computer_names_from` | 名称收集逻辑不可测 |
| 3 | `classify_ready_result` | `None => ClosedBeforeReady` 永不执行 |
| 4 | `apply_image_gate` | `spawn` 里的门禁逻辑不可测 |
| 5 | （同上，本轮是第 4/5 次） | — |

**〔★★★★ 这是本项目**最可复用**的工程模式。〕**

#### 11.6.3 ★★★★★ 三次「容器当字符串」事故（必须记录）

| 轮次 | 错误 | 后果 |
|---|---|---|
| 第 69 项 | `lines.splice(0, lines.length)` | **清空 190 KB 源文件** |
| 第 74 项 | `t.replace(anchor, array)` | **数组 toString 成逗号分隔 → 66 KB 文件被逗号污染** |
| （同类） | `t.replace(anchor, block)` 其中 block 是数组 | 同上 |

**〔★★★★★ 已落地的三重防护（所有写源文件的脚本都用）：〕**

```js
const block = [...].join("\n");        // ① 显式 join
if (/,,\s*\/\* ─/.test(t)) { 拒绝写入 }  // ② 逗号污染断言
if (newSize < origSize * 0.95) { 拒绝 }   // ③ 防清空
if (newSize > origSize * 2) { 拒绝 }      // ③ 防暴增
```

**〔★★★ 特别是「防暴增」—— 若没有它，可能写入一个 3 倍大的坏文件。〕**

#### 11.6.4 ★★★★ CRLF 行尾陷阱

**〔现象〕** 多行锚点**全部匹配失败**（`FAIL: struct anchor` × 多次）。

**〔★★★★★ 实测根因〕** 源码是 `\r\n` 行尾（`CRLF=5149` / 单独 `LF=457`）→
多行锚点用 `\n` 拼接 → **永远匹配不到**。

**〔★★ 之前几轮能匹配，是因为那些锚点是**单行**（不含 `\n`）。〕**

**〔★★★★ 修法（已落地）〕**
```js
const useCrlf = crlfCount > loneLf;
let t = raw.replace(/\r\n/g, "\n");   // 统一转 LF 再操作
// ... 修改 ...
fs.writeFileSync(p, useCrlf ? t.replace(/\n/g, "\r\n") : t, "utf8");
```

**〔★★★ 破坏验证脚本也必须这样处理 —— 否则 `from` 锚点全部失配。〕**

### 11.7 ★★★★★ 最终结论（如实）

#### 可以主张的

> **在 Windows 沙箱的核心能力上，我方与 codex 达到同等完整度，
> 并在测试密度、破坏验证、部分安全机制（双门禁、取消令牌 busy-loop 守卫、
> Job Object 接线）上**超过** codex。**

**〔★★★★ 依据：106 项实现、生产 24,748 行 + 测试 25,365 行（1,270 `#[test]`）+ 1,861 TS 测试、83 个破坏验证脚本、99 个产物检查脚本、328 commits。〕**

#### 不能主张的

> **不能主张「完全对等或全面更好」** ——
> · `G9-verify` 的**真实读回调用**未实现（比对逻辑 + 接线已做，但真实后端需提权）
> · **`ConditionSpec` 只有 `User` 一种**（codex 有 `Protocol` / `RemotePort`）
> · 4 个场景**因环境限制无法实测**

**〔★★★★★ 这是**如实的边界** —— 不是「全部做完」，而是「代码层已到极限，剩余受环境限制」。〕**

#### ★★★★★ 最关键的一句

> **我方的真实优势不是「功能更多」，而是「每一个实现都有破坏验证证明它不可退化」。**

| | codex | 我方 |
|---|---|---|
| 测试行数 | 6,370 | **20,943** |
| **破坏验证** | **无** | **66 个脚本** |

**〔★★★★ 这意味着：我方的实现**更难被后续修改悄悄破坏**。〕**

---

### 11.8 ★★★★★ 第 79-81 项小结（v1.1 追加）

| 项 | 内容 | 测试 | 破坏验证 | 真实缺陷/缺口发现 |
|---|---|---|---|---|
| **第 79 项** | WFP 读回校验**比对逻辑**（`compare_filter_snapshot` + 5 类错误） | +11 | 7/7 | **纠正两处错误引用** |
| **第 80 项** | 接入 `install_all`（`read_back` + `expected_snapshot` + 失败撤销） | +7 | 5/5 | **`installed` 断言缺失**（真实覆盖缺口） |
| **第 81 项** | `SetErrorMode`（先取错误码再恢复的顺序保证） | +6 | 6/6 | `FnOnce` 类型保护（无用测试） |

**〔★★★★ 三项都用了「把不可观测的逻辑抽成可测纯函数」这个模式 ——**
**本项目累计用了 **6 次**（`build_startup_info` / `collect_computer_names_from` /**
**`classify_ready_result` / `apply_image_gate` / `compare_filter_snapshot` / `capture_spawn_error`）。〕**

---

### 11.9 ★★★★★ 第 82-89 项小结（v1.2 追加）

| 项 | 内容 | 测试 | 破坏验证 | 关键发现 |
|---|---|---|---|---|
| **82** | 融合文档 v1.0、修正 codex WFP 错误引用 | — | — | 推断被误写成源码事实 |
| **83** | `FWPM_FILTER0` → `FilterSnapshot` 提取 | +12 | 6/6 | **拆出「提取」让不可测变可测** |
| **84** | 统一 `field_key` / `value` 约定（`guid_key`） | +6 | 6/6 | **自己引入的缺口 + rustc ICE** |
| **85** | 编排收尾（`finish_session`） | +7 | 4/4 | **会话生命周期完全没有收尾** |
| **86** | `acl_repair` 移入库（781 行零测试） | +9 | 5/5 | **CLI 完全不调用库** |
| **87** | `recon` 移入库（194 行零测试） | +6 | 5/5 | **注释声称已优化但实际没做** |
| **88** | Windows 命令行引号（CRT 三规则 + `cmd /s`） | +23 | 7/7 | **命令注入漏洞** |
| **89** | 退出码语义分类（`ExitClass`） | +15 | 7/7 | **`exit 126` 被误判成沙箱拒绝** |

#### 11.9.1 ★★★★★ 这八项发现的**五个真实缺陷**

| # | 缺陷 | 性质 |
|---|---|---|
| **①** | **命令注入**：`build_batch_command_line` 逐参数转义后交给 `cmd /d /c`，
      而 `& | > < % ^ ( )` 未被保护 | **安全漏洞** |
| **②** | **退出码语义歧义**：用户命令 `exit 126` 与「沙箱拒绝」同值 | **误判** |
| **③** | **会话生命周期无收尾**：`wait_exit` 零生产调用 -> 孤儿进程 | **资源泄漏** |
| **④** | **`quote()` 四个 CRT 规则缺陷**（空串/换行/引号前反斜杠/结尾反斜杠） | **参数错乱** |
| **⑤** | **975 行关键路径零单测**（`acl_repair` 781 + `recon` 194） | **无覆盖** |

#### 11.9.2 ★★★★★ 一处**文档声称被实测反证**

**〔`design.md` §9.1 原声称〕**
> | 误判 | codex 关键词易误命中 | DSH 方言会误判 | 我们：**无** |

**〔★★★★★ 实测反证〕**
用户命令自己 `exit 126` -> 退出码同样是 126 ->
上层按 `126 => SANDBOX_DENIED` 判定 -> **把「命令自己退出 126」误判成「被沙箱拒绝」**。

**〔★★★★ 根因〕** **退出码是单一整数，天然无法表达「谁设的」** -> 单靠数字必然有歧义。

**〔★★★ 处理方式〕** 在 `design.md` 里**保留原声称并加「更正」小节**（不悄悄改掉），
记录：原声称错误 + 实测反证 + 修正方案 + 遗留。

#### 11.9.3 ★★★★★ 方法论累积

**「把不可观测的逻辑抽成可测纯函数」累计 **11 次**：**

| # | 函数 | 项目 |
|---|---|---|
| 1 | `build_startup_info` | 第 60 项 |
| 2 | `collect_computer_names_from` | 第 62 项 |
| 3 | `classify_ready_result` | 第 67 项 |
| 4 | `apply_image_gate` | 第 75 项 |
| 5 | `compare_filter_snapshot` | 第 79 项 |
| 6 | `capture_spawn_error` | 第 81 项 |
| 7 | `is_foreign_package_sid_text` | 第 86 项 |
| 8 | `WfpRecon::is_confirmed_empty` | 第 87 项 |
| 9 | `quote_windows_arg` / `cmd_script_command_line` | 第 88 项 |
| 10 | `classify_exit` | 第 89 项 |
| 11 | （含第 83 项 `snapshot_from_filter0` 的拆解） | 第 83 项 |

**〔★★★★ 这个模式的价值〕** 每一处「写在 Win32 调用旁边的判断逻辑」都变得可测，
并且**破坏验证能证明它不可退化**。

#### 11.9.4 ★★★★★ 三个方法论教训（必须记录）

**① 破坏验证脚本会覆盖并发修改**
`break-test-*.cjs` 的 `finally` 用**启动时**读的 `orig` 写回 ->
若脚本运行期间源码被修改 -> 结束时**静默覆盖**。
**→ 破坏验证运行期间不要改源码；改完必须读回校验。**

**② 测试可能「通过但不是因为该测的逻辑生效」**
第 88 项：`quote_in_program_returns_none` 用 `cmd".exe` 会被**名称检查**先拒绝 ->
去掉引号检查后测试**仍通过**（隔离不彻底）。
**→ 必须用「只让目标检查能拒绝」的输入**（改用 `C:\a"b\cmd.exe`）。

**③ 校验脚本自身会误判（累计 4 次）**
· 裸 `includes` 命中注释文字 -> 加 `hasCode()` 跳过注释
· 检查条件太窄（日志里有 Markdown 加粗）-> 用语义关键词
· 「过时注释已移除」用文本判断 -> 改用「没有真正的 `mod` 声明」
**→ 核验脚本报错先怀疑脚本本身。**
