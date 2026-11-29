# 第 102 轮 · 沙箱改用专用账号（v1.1 → v1.2 反转）

> 用户：「那我们也要」
> 本文记录设计反转 + 实测发现 codex 在你机器上到底做了什么。

## ① ★★ 实测：codex 在本机真的建了这些东西

**不是从源码推断，是 `Get-LocalUser` / `Get-NetFirewallRule` 查出来的。**

### 两个本地用户账号

```text
Name                 Enabled   密码设置              上次登录
CodexSandboxOffline  True      2026-10-22 11:57      2026-10-22 12:05
CodexSandboxOnline   True      2026-10-22 11:57      （从未登录）
```

### 一个本地用户组

```text
CodexSandboxUsers   ← 两个账号都属于它（还有 Users 组）
```

### 六条防火墙规则

```text
codex_sandbox_offline_block_outbound       Outbound Block 启用
codex_sandbox_offline_block_inbound        Inbound  Block 启用
codex_sandbox_offline_block_loopback_udp   Outbound Block 启用
codex_sandbox_offline_block_loopback_tcp   Outbound Block 启用
Codex × 4                                   Inbound  Allow 启用
```

### 磁盘结构（`~/.codex/`）

```text
.sandbox/
    setup_marker.json      version=5, offline_username, online_username,
                           created_at, proxy_ports, allow_local_binding,
                           read_roots, write_roots
    deny_read_acl_state.json
    sandbox.YYYY-MM-DD.log  ← 每天一个，实测有 30+ 个
.sandbox-secrets/
    sandbox_users.json     password 是 DPAPI blob 的 base64
                           （前缀 AQAAANCMnd8BFdERjHoAwE/Cl+s 是 DPAPI 特征）
.sandbox-bin/
    codex-command-runner-<ver>.exe   8.2 MB  ← helper 物化
.sandbox_migration/
```

### 日志暴露了 codex 有两条路径

```text
[.. codex.exe] MXC availability: false
[.. codex.exe] Windows sandbox selection: unelevated
```

**所以 codex 会自己选 `unelevated` 或 `elevated`** —— 不是只有一条路。

## ② ★ 为什么这是问题

```text
一个 AI 编程工具在你机器上：
  ① 创建了 2 个用户账号
  ② 创建了 1 个用户组
  ③ 装了 6 条防火墙规则
  ④ 全部需要管理员权限
  ⑤ 默认不显著告知
```

**时间点是 `2026-10-22 11:57`** —— 你大概点过一次 UAC，
但那次提示不会告诉你"要建两个账号"。

**而且卸载后可能残留**：实测这三样东西即使没有 marker 也还在。

## ③ 设计反转：v1.1 → v1.2

| | v1.1 | v1.2 |
|---|---|---|
| 账号 | **不采用**（受限令牌） | **采用**（照 codex） |
| 理由 | 部署简单 | 用户明确要求；且实测证明可行 |

**关键判断**：v1.1 说"我们比 codex 弱"，**v1.2 之后不成立了** ——
`elevated` 路径和 codex 用的是同一种机制。

## ④ 我们的设计：两条路径

| 路径 | 何时用 | 身份 | 强度 | 改动系统 |
|---|---|---|---|---|
| **`unelevated`** | 默认（账号未装） | 受限令牌 | 中 | **零** |
| **`elevated`** | 已装专用账号 | **专用账号登录令牌** | **强** | 建账号/组/规则 |

**v1.1 的 545 行不废弃** —— 它成为 `unelevated` 路径。

### 我们要建的东西（照 codex）

```text
账号  JlcSandboxOffline / JlcSandboxOnline
组    JlcSandboxUsers
密码  DPAPI 加密 → ~/.jlc/.sandbox-secrets/sandbox_users.json
marker ~/.jlc/.sandbox/setup_marker.json（带 version）
helper ~/.jlc/.sandbox-bin/jlc-sandbox-<ver>.exe（物化）
规则  4 条 jlc_sandbox_offline_block_*
日志  ~/.jlc/.sandbox/sandbox.YYYY-MM-DD.log
```

## ⑤ ★★ 我们比 codex 多做的三件事

codex 静默创建、不告知、卸载可能残留。**我们把它当硬要求：**

### ① 安装前明确告知

```text
$ jlc sandbox install

这个操作会：
  · 创建 2 个 Windows 本地账号：JlcSandboxOffline、JlcSandboxOnline
  · 创建 1 个本地组：JlcSandboxUsers
  · 安装 4 条防火墙规则（前缀 jlc_sandbox_）
  · 在 ~/.jlc/.sandbox-secrets/ 存加密后的账号密码
  · 需要管理员权限（会弹 UAC）

它们的作用：让 agent 跑命令时以"另一个用户"身份运行，
这样它无法访问你私有的文件。
全部可以用 `jlc sandbox uninstall` 一键移除。

继续？[y/N]
```

### ② `jlc sandbox status` 随时可查

```text
沙箱状态：已安装（version 1, 2026-11-29 12:40）
  账号  JlcSandboxOffline  ✓ 启用
  账号  JlcSandboxOnline   ✓ 启用
  组    JlcSandboxUsers    ✓ 存在（2 成员）
  规则  4 条               ✓ 全部启用
  目录  ~/.jlc/.sandbox/   ✓
```

### ③ `jlc sandbox doctor` 检测孤儿

```text
⚠ 发现不属于当前安装的残留：
   账号 JlcSandboxOffline（marker 缺失）
   → 建议：jlc sandbox cleanup --orphans
```

**〔为什么这条重要〕** 实测发现 codex 的账号/组/规则**即使删了目录也还在**。

## ⑥ ★ 一项我原来漏的：隐藏账号

codex 有 `hide_users.rs`（168 行），作用是**让账号不出现在登录页**。

**我们既然建账号，必须做这个。** 否则用户打开登录界面会看到
`JlcSandboxOffline` —— 那非常吓人。

已补为 **S19**。

## ⑦ 提权 helper 的安全要求

```text
主进程（无提权）
  └─ ShellExecuteExW(runas, helper exe, payload.json)   ← 弹 UAC
       └─ helper（已提权）
            ├─ 校验 payload
            ├─ 建组 / 建账号 / 设密码（DPAPI）/ 装防火墙 / 锁 ACL
            ├─ 写 setup_error.json（结构化失败报告）
            └─ 写 setup_marker.json
```

| 要求 | 为什么 |
|---|---|
| **helper 只认 payload 文件，不认命令行参数** | 否则它就是一个"任意提权执行器" |
| **payload 带一次性 token**，主进程生成 | 防止别的程序构造 payload 触发 helper |
| **helper 校验自己所在目录** | 防止被复制到别处当提权跳板 |

## ⑧ 规模估算更新

| | v1.1 | v1.2 |
|---|---|---|
| Rust | 约 3,950 | **约 7,220** |
| TS | 约 1,200 | 约 1,200 |
| 含现有 | 约 5,700 | **约 8,420** |

**vs codex 的 11,937**：差约 3,500 行。

**但文档里明确写了**：

> 8,800 vs 11,937 不是"我们更精简"，而是**少了 codex 五项工程**
> （ssh_config_dependencies / hide_users / stdio_bridge / wrapper / cap）。

## ⑨ 错误分类：8 类 → 12 类

新增与提权相关的四类：

```text
setup_elevation_required      需要提权但用户拒绝
setup_elevation_failed        UAC 弹窗失败/取消
setup_payload_invalid         helper 校验 payload 失败
setup_password_protect_failed DPAPI 加密失败
```

**〔为什么要分主进程/helper 两阶段〕** 主进程失败可以重试；
helper 失败可能需要人工清理残留。

## ⑩ 验收与顺序同步

```text
验收        28 → 36 条（新增 elevated/账号/告知/卸载/孤儿/隐藏）
破坏验证    14 → 17 条
实现顺序    22 → 28 步
```

**新增的 8 条验收里最关键的：**

| # | 标准 |
|---|---|
| 29 | ★ 安装前明确告知会改什么 |
| 31 | ★ 一键卸载清干净 |
| 33 | ★ 账号不出现在登录页 |
| 34 | ★ elevated 用专用账号跑命令 |
| 35 | ★ unelevated 不建任何账号 |

## ⑪ ★ 核验脚本不再删掉

**之前四轮脚本我跑完就删了 —— 那是错的**：文档改了就没防线。

本轮合并成 `.loop/verify-perm.cjs`（**66 条断言**），**保留进仓库**：

```text
① 引用的既有资产真的存在（不是编的）
② 五个权限维度 + deny 优先
③ 规模数据与实测一致
④ 四层 seam
⑤ 三种模式
⑥ 拒绝判定（退出码 vs stderr）
⑦ ★ v1.2 反转后无矛盾表述
⑧ 实测数据保留
⑨ 我们独有的三点
⑩ 安全细节
⑪ 诚实性
⑫ 结构完整性
```

**第 ⑦ 项是最有价值的**：反转后最危险的是旧表述残留在别处，
导致文档自相矛盾。脚本会检查三条旧措辞是否已清除。

## ⑫ 一次核验脚本的误报（第五次同类）

第四轮核验里两条失败：

```text
✗ 实测保留：密码设置时间 → 2026/10/22 11:57
✗ 实测保留：marker 版本   → "version": 5
```

**是脚本断言写错**：
- PowerShell 输出是 `2026/10/22`，但文档里统一写成 ISO 的 `2026-10-22`
- 文档写 `version=5`，我断言成 `"version": 5`

**核验脚本报错时先怀疑脚本** —— 这已经是第五次。

## 结果

**PASS（设计反转完成）**。文档 1,524 行；
验收 36 条、实现顺序 28 步、破坏验证 17 条；
核验脚本 66 条断言**保留进仓库**；
实测数据全部来自真实查询（不是源码推断）；
明确标注 v1.1→v1.2 的反转理由。

**仍未写实现代码。**
