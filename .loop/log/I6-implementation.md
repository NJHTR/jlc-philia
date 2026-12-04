# I6 实现日志：保留清理进程自己的登录（防 LUID 回收）

**日期**：阶段二第 32 项（第 3 层第 5 项）
**设计文档**：`.loop/fusion/design/I6.md`（501 行）
**源码依据**：`codex-rs/windows-sandbox-rs/src/uninstall_windows/retained_logons.rs`（73 行）
- `:19`（`RetainedLogons` 三个平行 Vec）
- `:21`（★★★★★ **注释**："Keeping each token open prevents its AuthenticationId from being recycled."）
- `:28`（`capture`）
- `:30`（`ensure!(tokens.len() <= 2)`）
- `:34`（`try_clone_to_owned`）
- `:36`（SID 校验）
- `:48`（`GetTokenInformation(TokenStatistics)`）
- `:64`（`contains`）
- `:68`（`contains_sid`）

---

## 一、★★★ 为什么需要「保留登录」

### 1.1 卸载必须先停一切沙箱工作

```text
① 禁用沙箱账号（新登录被拒）
② 停掉所有沙箱账号的进程
③ 释放所有沙箱登录令牌
④ 才能删资源（文件/ACL/WFP/账号）
```

**〔为什么〕**
- 进程还在跑 → 文件被占用 → 删不掉
- 进程持有 ACL 授权 → 撤销后行为未定义
- **最关键：删除账号时若有活跃登录 → `NetUserDel` 会失败**

### 1.2 ★★★ 但「停掉所有」是错的

**清理工作自己也是以沙箱账号身份跑的。**

**〔为什么清理需要那个身份〕**
取消 ACL 授权时，需要能**访问被授权的目录**。
若清理进程没有那个身份 → 撤销 ACL 可能失败。

**→ 必须「停掉所有，但保留清理进程自己的登录」。**

### 1.3 ★★ 两个失败方向（都不能错）

| 错误方向 | 后果 |
|---|---|
| **漏识别**（把自己的登录也停了） | 清理进程被杀 → **卸载中断** |
| **多识别**（把别人的登录当成自己的） | 该停的没停 → **删账号失败** |

---

## 二、★★★★★ 本项最深的洞察

**codex 源码注释（`retained_logons.rs:21`）：**
> `// Keeping each token open prevents its AuthenticationId from being recycled.`

### 2.1 「保留令牌」的目的不是「保持登录活跃」

**而是「防止 LUID 复用」。**

### 2.2 为什么

Windows 的 `AuthenticationId`（LUID）在登录会话结束时**可能被回收**。

若释放了令牌 → LUID 可能被**另一个登录复用** →
之后比对「这个 LUID 是不是我的」就会**误判**。

**→ 持有句柄是**正确性前提**，不是资源管理技巧。**

### 2.3 ★★★ 这在代码里的体现

**我方把这个洞察变成可测试的字段：**

```rust
pub struct RetainedLogin {
    pub sid: String,
    pub auth_id: AuthId,
    /// ★★★ 令牌句柄是否有效（持有句柄是正确性前提）
    pub token_held: bool,
}
```

**并且 `capture` 里校验它：**

```rust
if !cand.token_held {
    return Err(format!(
        "★★★ 账号 {} 的令牌句柄无效 —— \
         无法保证 LUID 不被回收（比对结果不可信）", cand.sid
    ));
}
```

**→ codex 靠「持有 `OwnedHandle`」隐式保证；我方**显式**成字段 + 校验。**

**有测试 `capture_rejects_invalid_token_handle` + 破坏场景⑤。**

---

## 三、★★★ 实测依据（`probe_luid`，此前已跑）

| 实测 | 结果 | 对本项的意义 |
|---|---|---|
| LUID 值 | `0x00000000:0x000482F4`（**稳定**） | 可以拿它做身份比对 |
| `TOKEN_STATISTICS` 大小 | **56 字节** | `returned` 校验必须用 56 |
| 是否含 `SessionId` | **不含** | **不能用会话 ID 比对，只能用 LUID** |

### 3.1 ★ `display()` 格式对齐实测

**实测打印的是 `0x00000000:0x000482F4`** → 我方 `display()` 照抄这个格式：

```rust
pub fn display(&self) -> String {
    format!("0x{:08X}:0x{:08X}", self.high, self.low)
}
```

**有测试 `auth_id_display_matches_probe_format` 断言完全一致。**

**→ 便于把代码输出与实测输出直接对照。**

### 3.2 ★ LUID 字节布局（ABI 关键）

**`windows::Win32::Foundation::LUID` 的字段顺序是 `{ LowPart: u32, HighPart: i32 }`。**

→ 我方 `to_luid_bytes()` 必须 **LowPart 在前**（小端）。

**〔若顺序错了〕** 与 Windows 交换数据时会算错 LUID →
比对永远不匹配 → **保留的登录识别不出来** → 把自己的进程停掉 → **卸载中断**。

**有测试 `auth_id_bytes_are_low_first` + 破坏场景⑧。**

---

## 四、★★★ `capture` 的四重校验（逐条对照 codex）

| # | 校验 | codex 行 | 为什么 |
|---|---|---|---|
| **①** | `tokens.len() <= 2` | `:30` | 我方只有 offline + online 两个账号 |
| **②** | **SID 必须是受管沙箱账号** | `:36` | 防止把**别人的登录**当自己的 → 该停的没停 |
| **③** | SID 不重复 | `:38` | 同账号两个令牌 → 只保留一个（多保留会掩盖泄漏） |
| **④** | **句柄必须有效** | `:21` 注释 | 否则 LUID 可能已回收 → 比对不可信 |

**〔★ ④ 是我方从注释里**推导出**的显式校验〕**
codex 靠类型（`OwnedHandle`）保证；我方在纯数据层显式校验。

**破坏场景③⑤ → 都被捕获 ✅**

---

## 五、★★★ 停进程判定（本项的核心逻辑）

```rust
pub fn classify_process(proc, retained, managed_sids) -> StopDecision {
    if !managed_sids.contains(&proc.sid) { return SkipNotSandbox; }
    if retained.contains(proc.auth_id)    { return SkipRetained; }
    Stop
}
```

### 5.1 ★★★ 为什么必须 SID + LUID **双重**判定

| 只用 | 问题 |
|---|---|
| **只用 SID** | 无法区分「同一账号的不同登录」→ **会把清理进程自己的登录也跳过**（局部正确）但**也会跳过所有同账号进程**（错误） |
| **只用 LUID** | 若 LUID 已被回收复用 → 误判 |

**→ SID 确定「是不是沙箱账号」，LUID 确定「是不是自己」。**

**有测试 `stopping_other_login_of_same_account`（同账号不同 LUID → 必须停）
+ `skips_retained_process`（保留的 → 必须不停）。**

### 5.2 ★★★ 一个专门的测试覆盖两个失败方向

```rust
#[test]
fn both_failure_directions_are_covered() {
    // ① 漏识别检查：自己的进程不能停
    // ② 多识别检查：别人的进程必须停
}
```

---

## 六、测试（25 个）

| 组 | 数量 | 覆盖 |
|---|---|---|
| **AuthId** | 4 | **display 对齐实测格式** / 字节往返 / **LowPart 在前** / 可排序 |
| **★★★ capture** | 7 | 接受 2 个 / 接受空 / **拒超 2** / **拒非沙箱 SID** / **拒重复 SID** / **拒无效句柄** / **整批拒绝** |
| **contains** | 5 | 匹配 LUID / **精确非前缀** / 匹配 SID / 空集合 / 批量收集 |
| **★★★ 停进程判定** | 6 | 停普通进程 / **跳过保留的** / **跳过非沙箱** / **两个保留都跳过** / **同账号其它登录必须停** / **两个失败方向** |
| StopDecision | 2 | 解释互不相同 / only Stop 返回 true |
| 常量 | 1 | `MAX_RETAINED_LOGONS = 2` |

---

## 七、破坏验证（`break-test-i6.cjs`）

**9 个破坏全部被捕获 + 无害改动通过**

| # | 破坏 | 抓到者 |
|---|---|---|
| **①** | **★★★★★ `contains` 总是 true（多识别）** | **6 个测试** |
| **②** | **★★★★★ `contains` 总是 false（漏识别）** | **4 个测试** |
| **③** | **非沙箱 SID 不校验** | 进程异常捕获 |
| ④ | 重复 SID 不校验 | `capture_rejects_duplicate_sid` |
| **⑤** | **句柄无效不校验** | 进程异常捕获 |
| ⑥ | 数量上限不校验 | `capture_rejects_more_than_two` |
| ⑦ | LUID 只比 LowPart | `contains_is_exact_not_prefix` |
| ⑧ | LUID 字节布局反了 | 2 个测试 |
| ⑨ | 判定忽略 SID | `skips_non_sandbox_process` |
| ⑩ | 只改注释 | ✅ 不误报 |

### 7.1 ★★★ 一个稳定性修正（重要）

**第一版：场景⑩（只改注释）被误判为「💥 进程异常 → 有效捕获」→ ❌。**

**〔根因〕**
`runTestsOnce` 在「没有 `test result` 输出」时直接返回 `crashed`（**不重试**）。
但「没有 test result」可能是**偶发的基础设施问题**：
- rustc 偶发崩溃（此前遇到过 `STATUS_ILLEGAL_INSTRUCTION`）
- cargo 增量编译的临时异常
- 磁盘/杀毒软件的瞬时干扰

**〔修正〕对 `crashed` 也重试（最多 3 次）**

**〔为什么这不削弱验证强度〕**
一个「真实的代码缺陷导致崩溃」是**确定性**的 —— 重试多少次都一样崩。
只有偶发的基础设施噪声才会因为重试而消失。

**→ 修正后场景⑩ 稳定通过。**

**〔★ 这个修正同时应用到了 H3 的破坏验证〕**（同一个缺陷）

---

## 八、构建产物检查

```text
[1] build --release    exit 0
[2] jlc-sandbox.exe (226 KB)
[3] --recon: exit=0, 612 字节
[4] lib 单测 638 passed
    no_reparse 集成 6 passed
    acl_mutex 集成 5 passed
[5] 系统完整性 + ★ I6 特有检查
    TEMP ACL 完整: ✅
    无残留 UAC 进程: ✅
    测试临时目录无残留: ✅
    I6 纯逻辑不创建系统对象: ✅
```

---

## 九、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| **★★★ 真实的 `GetTokenInformation(TokenStatistics)` 调用** | ⚠️ **未实现** —— 本项只做**纯逻辑**（LUID/SID 比对），不调用 API |
| **`try_clone_to_owned` 的真实句柄克隆** | ⚠️ 未实现（需要真实令牌句柄） |
| **LUID 是否真的会被回收** | ⚠️ **未实测** —— 「保留句柄防回收」来自 codex 注释，**不是我方实测** |
| **`TOKEN_STATISTICS` 56 字节的校验** | ⚠️ 未实现（需要真实 API 调用） |
| **真实进程枚举 + 匹配** | ⚠️ 未实现（需要 `EnumProcesses` / 令牌查询） |

### 9.1 ★★★ 本项的真实边界

**I6 只做「纯逻辑」：LUID/SID 的捕获校验 + 比对判定。**

**〔为什么不调 API〕**
`GetTokenInformation(TokenStatistics)` 需要**真实的令牌句柄** →
而获得令牌需要 `LogonUser`（需先建号，建号需提权）→
**→ 与 I3 的成功路径同样不可验证。**

**〔能验证什么〕**
- ✅ 四重校验的逻辑（数量/受管 SID/不重复/句柄有效）
- ✅ LUID 的字节布局（ABI 关键）
- ✅ 精确匹配（非前缀）
- ✅ **两个失败方向的判定**（漏识别 / 多识别）
- ✅ 同账号不同登录的区分

**〔不能验证什么〕**
- ❌ 真实 LUID 是否会被回收
- ❌ `GetTokenInformation` 的返回是否 56 字节
- ❌ 真实进程的令牌能否正确读取

### 9.2 ★★★ 一个必须诚实标注的推断链

**「保留句柄防 LUID 回收」是 codex 注释说的，我方**没有实测**。**

**〔为什么没测〕**
要测「LUID 是否被回收」需要：
1. 提权建号
2. `LogonUser` 两次（同一账号）
3. 记录两个 LUID
4. 关闭第一个令牌
5. 再登录一次，看 LUID 是否复用第一个

**→ 需要提权 + 多次登录 → 无法在本会话验证。**

**〔但本项的实现是合理的〕**
即使「防回收」的假设不成立，「持有句柄」也不会造成错误
（只是多余）。**→ 这个假设即使错了，实现也不会有害。**

**〔→ 标记 INCONCLUSIVE，但不是风险点。〕**

### 9.3 ★★ 与 codex 的一处差异

| | codex | 我方 |
|---|---|---|
| 数据结构 | 三个平行 `Vec`（`_tokens` / `ids` / `sids`） | **一个 `Vec<RetainedLogin>`** |
| 为什么 | 句柄必须与 LUID/SID 分开持有（`OwnedHandle` 有 Drop） | 纯数据层，把「句柄有效」显式成字段 |

**〔我方的优势〕**
一个 `Vec` 保证三者**始终对应** —— 平行 `Vec` 若删除顺序出错会导致错位。

**〔我方的代价〕**
真实实现时仍需持有 `OwnedHandle` → 会加回一个 `_tokens: Vec<OwnedHandle>`。
**→ 本项只做逻辑层，句柄留给系统调用层。**

---

## 十、下一步

**剩余 2 项：U1（卸载全流程）/ W3（persistent 规则）。**
