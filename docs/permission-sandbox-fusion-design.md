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

## 八、设计进度

| 能力 | 设计文档 | 实测探针 | INCONCLUSIVE |
|---|---|---|---|
| A6 读白名单解析 | ✅（23 处出处） | 读源码 | 0 |
| A7 deny-read 增量状态 | ✅（30 处） | `probe_materialize` | 0（发现 codex 破坏性缺陷） |
| A8 grant 生命周期 | ✅（28 处） | 读 `acl.ts` 430 行 | 0 |
| A9 路径互斥 | ✅（5 处） | `probe_mutex`（8 并发→恰好 1 GOT） | 0 |
| A10 拒绝 reparse | ✅（23 处） | `probe_reparse`（父链缺口证实） | 0 |
| A11 所有者校验 | ✅（13 处） | `probe_sid`（推翻我的推断） | 0 |
| A12 拒绝根目录 | ✅（6 处） | `probe_finalpath`（junction→根被识别） | 0 |
| I1 账号创建 + 组 | ✅（22 处） | `probe_account`（纯随机 3.2% 缺类） | 0 |
| P3 私有桌面 | ✅（31 处） | `probe_desktop`（四组全 PASS） | 0 |
| P4 stdio 接管 | ✅（16 处） | 三个 `.cjs` 探针（对照链） | 0 |
| Y2 external-sandbox | ✅（19 处） | `probe_container` | **2（如实标注）** |
| Y3 Rust 策略带 network | ✅（13 处） | `probe_policy_compat` | 0 |

**12 / 27 完成。** 核验脚本 `.loop/verify-fusion-design.cjs` → 12/12 通过。

### 8.1 各层进度

```text
第 0 层  8/8  ✅  完成
第 1 层  4/8      待: I2 I4 I5 S1
第 2 层  0/5      待: H1 I3 S2 S4 W1
第 3 层  0/4      待: H2 I6 U1 W2
第 4 层  0/2      待: H3 W3
```

### 8.2 实测推翻的推断（累计 5 处）

| # | 我的推断 | 实测事实 |
|---|---|---|
| 1 | 「不应照抄 `resolve_sid(name)`，依赖本地化」 | 英文 canonical 名在任何语言系统都能查 |
| 2 | 「codex 只加组成员不建组，是缺口」 | `winutil.rs:226` 确实建组 |
| 3 | 「目录占位无害」 | **目录占位阻止同名文件创建（错误 5）** |
| 4 | 「私有桌面与受限令牌不兼容」 | 兼容；是我的探针令牌构造错了 |
| 5 | 「容器里建令牌可能失败」 | **无法验证（本机不在容器内）→ INCONCLUSIVE** |

### 8.3 本会话「方法误报」累计 11 次

最近三次：

| # | 误报 | 根因 |
|---|---|---|
| 9 | 探针改坏 UTF-8 首字节 → 误判 `truncate()` 有 bug | 为测试方便改数据 |
| 10 | `NOT_IMPLEMENTED` 硬编码过时 | 清单写于实现之前 |
| 11 | 私有桌面「不兼容」 | 令牌构造三个前提没满足 |

---

## 九、设计阶段的出口条件（可核验）

| 条件 | 判据 | 工具 |
|---|---|---|
| 27 项全部有设计文档 | `.loop/fusion/design/<ID>.md` 存在 | `verify-fusion-design.cjs` |
| 每项有源码出处 | 每文档 ≥ 2 处 `file:line` | 同上 |
| 无未解或已显式标注 | 每文档有「未解/INCONCLUSIVE」段 | 同上 |
| 有取舍说明 | 每文档有「取舍」段 | 同上 |
| 状态一致 | `state.json` 与磁盘对账 | 同上 |
| 实现顺序确定 | `arch.json` 拓扑序无环 | `arch.cjs` |
