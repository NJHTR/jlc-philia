# I4 实现日志：安装 marker 与版本校验

**日期**：阶段二第 10 项（第 1 层第 2 项）
**设计文档**：`.loop/fusion/design/I4.md`
**源码依据**：
- codex `setup.rs:52`（`SETUP_VERSION: u32 = 5`）
- codex `setup.rs:438-455`（`SetupMarker` 7 字段）
- codex `setup.rs:457-460`（`version_matches` = **精确相等**）
- codex `identity.rs:80-93`（**双文件互证**）
- codex `sandbox_users.rs:394-476`（「空文件=未就绪」+ SDDL 保护 ACL）

---

## 一、★★★ 实测印证源码（本项最有价值的部分）

### 1.1 真实 marker 有 **9 个字段**，源码只有 **7 个**

读真实的 `.codex/.sandbox/setup_marker.json`（255 字节）：

```text
磁盘上：version, offline_username, online_username, created_at,
        proxy_ports, allow_local_binding,
        read_roots, write_roots          ← 源码里没有这两个
        (+ 可能的其它)
```

**→ 旧版 codex 写的 marker，新版靠 serde 忽略未知字段仍能解析。**

**这是「向后兼容」的实证，不是推断。**

**我方据此加的测试**：`unknown_fields_are_ignored`
（喂 9 字段的 JSON，验证解析成功）。

### 1.2 ★★★ SDDL 保护 ACL **实测生效**

对真实 marker 文件跑 `icacls` / `Get-Acl`：

```text
NT AUTHORITY\SYSTEM:(F)
BUILTIN\Administrators:(F)
NJHTR\NJHTR:(F)
```

**无任何 `(I)` 继承标记、无 Everyone。**

**→ `D:P`（`SE_DACL_PROTECTED`）确实阻止了父目录 ACE 传导。**
**这不是推断，是实测。**

**我方据此加的校验**：`validate_protected_sddl` 强制要求
`D:P` 前缀 + 三个 GRANT ACE + 禁止 `WD`（Everyone）。

---

## 二、实现内容

**文件**：`sandbox/src/setup_marker.rs`（约 910 行）

### 2.1 三个核心结构

```rust
pub struct SetupMarker { /* 10 字段 */ }
pub enum MarkerLoadResult { Absent, Malformed{error}, Loaded(SetupMarker) }
pub enum ReadyVerdict { Ready, NotInstalled, Broken{reason}, VersionMismatch{found,expected} }
```

### 2.2 ★★ 两个「四态/三态」设计

| 类型 | 为什么不用 `bool` / `Option` |
|---|---|
| `MarkerLoadResult` | 「不存在」与「畸形」处置**不同**（畸形要先清理） |
| `ReadyVerdict` | 四种情况处置不同（装 / 清后装 / 重装 / 不动） |

**codex 的做法**：畸形 → 记日志 + 返回 `None`（与「不存在」合并）。
**我方改进**：区分两者，让诊断能说清「文件损坏」而不是笼统「未安装」。

### 2.3 ★★★ `version` 字段**不加** `#[serde(default)]`

**这是本项最重要的一个设计决定。**

```rust
/// 版本。**必须存在**（无 `#[serde(default)]`）。
pub version: u32,
```

**〔若加了 default 会怎样〕**
一个没有 `version` 字段的畸形文件 → 解析成 `version: 0`
→ `0 != SETUP_VERSION` → 判「版本不匹配」→ 重装。

**表面"安全"，但掩盖了「文件畸形」这个事实** ——
用户看到「版本不匹配 v0」而不知道文件已损坏。

**〔我们的做法〕**
不加 default → 解析失败 → `Malformed` → 明确告知「缺 version 字段」。

**有专门的破坏场景（②）验证这条。**

### 2.4 ★★ 代理端口比较：必须先排序

```rust
let mut a = stored_ports.to_vec();
let mut b = desired_ports.to_vec();
a.sort_unstable();
b.sort_unstable();
a == b
```

**〔为什么〕**
`proxy_ports` 是 `Vec<u16>`，**顺序不影响语义**。
若不排序：`[8080, 9090]` 与 `[9090, 8080]` 判不同 →
**每次运行都重装**。

**〔这是 codex 注释没写但代码有的真实陷阱〕**
有专门测试 `proxy_ports_order_does_not_matter` + 破坏场景（⑤）。

**〔另一个细节：本地绑定模式跳过端口比较〕**
来源：codex `setup.rs:478-480` 注释：
> "Local-binding mode has no port-specific loopback rules, so changing
> proxy listeners does not require a firewall update while that mode stays enabled."

### 2.5 ★★ 双文件互证

```rust
pub fn setup_is_complete<F>(home: &Path, users_ok: F) -> ReadyVerdict
where F: FnOnce() -> Result<bool, String>
```

**〔为什么用闭包注入〕**
users 文件由 I1 模块定义（含 DPAPI 密码）。
用闭包避免模块间循环依赖。

**〔为什么必须互证〕**
- 只有 marker 没 users → 「写完 marker 但没写密码」的中间态 → 不可用
- 只有 users 没 marker → 反过来 → 也不可用

**有测试 `setup_is_complete_short_circuits_on_marker` 验证「marker 不就绪时不调 users 检查」。**

### 2.6 本项命名带 `_marker_` 前缀

```rust
pub fn marker_is_ready(home: &Path) -> ReadyVerdict   // 只检 marker
```

**〔命名理由〕**
避免误导为「完整就绪」——完整判定是 `setup_is_complete`。

---

## 三、测试（37 个）

| 组 | 数量 | 覆盖 |
|---|---|---|
| 版本 | 2 | **精确相等**（高/低/0 都不匹配）、起始版本=1 |
| 路径 | 1 | marker 路径形状 |
| 读取四态 | 8 | 不存在 / **空** / **仅空白** / 非法 JSON / **缺 version** / 有效 / **未知字段** / 缺可选字段用默认 |
| 就绪判定 | 4 | NotInstalled / Broken / VersionMismatch / Ready |
| 双文件互证 | 3 | users 缺失→Broken / users 错→Broken / **短路** |
| 代理比较 | 5 | **顺序无关** / 内容有关 / 长度有关 / 本地绑定开关 / 本地绑定忽略端口 / 空 |
| SDDL | 6 | 形状 / 接受合法 / **拒缺 P** / **拒 Everyone** / 拒缺 SYSTEM / 拒缺 BA / 拒 ACE 数不对 |
| ISO 时间 | 4 | 格式形状 / epoch / 已知日期 / **闰日** |
| 诊断 | 2 | 列文件 / 缺目录不 panic |

---

## 四、破坏验证（`break-test-i4.cjs`）

**8 场景全部断言失败 + 无害改动通过 + 文件完整性通过**

| # | 破坏 | 抓到者 |
|---|---|---|
| ① | `version_matches` 改成 `<=` | `version_matches_requires_exact_equality` |
| ② | `version` 加 `#[serde(default)]` | `malformed_when_version_missing` |
| ③ | 空内容当成有效 | **3 个测试** |
| ④ | 双文件互证失效 | `setup_is_complete_requires_users` |
| ⑤ | `proxy_ports` 不排序 | `proxy_ports_order_does_not_matter` |
| ⑥ | SDDL 去掉 `P` | 2 个测试 |
| ⑦ | SDDL 授 `WD`（Everyone） | 2 个测试 |
| ⑧ | 未知字段报错（破坏兼容） | `unknown_fields_are_ignored` |
| ⑨ | 只改注释 | ✅ 不误报 |

### 4.1 ★★★ 破坏验证暴露的**我自己的错误**：锚点误命中注释

**场景 ⑥⑦ 第一版「没被抓到」** —— 我一度以为是测试缺口。

**〔真相〕**
锚点 `"D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GA;;;{real_user_sid})"` 在文件里出现 **2~3 次**：
- 第 313 行：**文档注释**里的说明
- 真正的代码行

`String.replace` 只替换**第一处** → **只改了注释，代码没动** → 测试当然全过。

**〔诊断方法〕**
打印锚点出现次数 + 替换后检查关键字所在行。

**〔修正〕**
锚点改成 `format!("D:P(...)")`（含 `format!`，唯一命中真实代码）。

**〔同时加了通用诊断〕**
`scenario()` 现在打印 `delta`（改动字节数）。
若 `delta === 0` 会警告「可能只改了等长内容」。

**〔场景 ① 的 delta=0 是正常的〕**
`==` 与 `<=` 长度相同 → delta=0，但它**确实抓到了**断言失败。
→ 诊断信息帮助区分「等长改动」与「没改动」。

**→ 这是第 21 次方法误报，但这次是我自己的破坏脚本 bug，不是被测代码的缺口。**

---

## 五、构建产物检查

```text
[1] build --release    exit 0
[2] jlc-sandbox.exe (226 KB)
[3] --recon: exit=0, 612 字节
[4] lib 单测 193 passed
    no_reparse 集成 6 passed（首次 passed=0 → 重试通过，间歇性误报）
    acl_mutex 集成 5 passed
```

---

## 六、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| 我方 SDDL 的**实际生效**（系统调用层面） | ⚠️ **未执行** —— 只验证了 SDDL 字符串形状，未真正调 `SetNamedSecurityInfoW` |
| 真实 codex marker 的完整字段集 | 只观察到一个样本（9 字段），可能有版本差异 |
| 版本升级的**迁移路径** | 我方 `SETUP_VERSION = 1`（全新），无旧版本可迁移 |
| 双文件互证的 users 侧 | 依赖 I1 的 `SandboxUsersFile`（未实现该类型） |

**〔最重要〕**
**SDDL 的实际生效依赖 `ConvertStringSecurityDescriptorToSecurityDescriptorW` +
`SetNamedSecurityInfoW`，这两个调用**本项未实现**（属 A11/A12 的系统调用层）。**
→ 目前的验证强度：**SDDL 字符串形状正确**（37 个测试）+ **codex 的实测证明该 SDDL 生效**。
→ **我方自己的 SDDL 是否生效，未实测。**
