# U1 实现日志：卸载全流程

**日期**：阶段二第 34 项（第 3 层第 6 项）
**设计文档**：`.loop/fusion/design/U1.md`（561 行）
**源码依据**：`codex-rs/windows-sandbox-rs/src/uninstall_windows.rs`（189 行）
- `:26`（`clean_up_legacy_windows_sandbox` —— 需提权）
- `:41`（`clean_up_packaged_windows_sandbox`）
- `:54`（★ `Drop` 注释：只释放锁，不回滚）
- `:56`（★★★★★ `#[must_use = "finish cleanup or leave the sandbox accounts
  disabled with their protections intact"]`）
- `:73`（`prepare_packaged_windows_sandbox_cleanup_with_retained_tokens`）
- `:80`（`users.disable()` → `capture` → `processes::stop`）
- `:86`（★★★ **失败时 `users.restore()` 回滚**）
- `:109`（`finish`）
- `:112`（`validate_current()`）
- `:117`（删 `.sandbox` / `.sandbox-secrets` / `.sandbox-bin`）
- `:130`（★★ `NotFound` → "skipping"，**不是错误**）
- `:139`（WFP / firewall / hidden-users 聚合）
- `:157`（删用户）
- `:163`（★★★★★ **条件性删组**）

---

## 一、★★★ 为什么卸载比安装更难

| | 安装 | 卸载 |
|---|---|---|
| 方向 | 加法 | **减法** |
| 可逆性 | 失败就重来 | **删了账号回不去** |
| 并发 | 可重试 | 必须处理**正在进行的工作** |

**→ 卸载必须：两阶段（可回滚的准备 + 尽量做完的清理）+ 错误聚合。**

---

## 二、★★★★★ 核心语义一：不能短路

**codex `:114` 注释：**
> "Independent cleanup steps continue after an error"

### 为什么不能短路

**若第 2 步失败就返回** → 账号还在 → 用户以为卸载了 →
**半卸载状态最危险**（账号存在但配置删了一半）。

**→ 必须尽量做完，最后聚合报告。**

**有测试 `finish_continues_after_failure`。**

### 2.1 ★★ 报告必须列出**全部**失败

**若只报第一个** → 用户修完再跑 → 又发现第二个 → **反复折腾**。

**有测试 `finish_reports_all_failures_not_just_first`（3 个失败全报）。**

**破坏场景①⑩ → 各导致 3 个和 1 个测试失败 ✅**

---

## 三、★★★★★ 核心语义二：条件性删组

**codex `:163`：**
```rust
if errors.is_empty()
    && !self.users.sids().any(|sid| self._retained_logons.contains_sid(sid))
{
    remove_sandbox_principal("CodexSandboxUsers")
} else {
    report("retaining sandbox group until cleanup finishes")
}
```

### 两个条件都必须满足

| 条件 | 为什么 |
|---|---|
| **① 前面无失败** | 若删目录失败 → 账号可能还持有那些目录的句柄 → 删组后账号变成「孤立」→ **更糟** |
| **② 无保留的登录** | 保留的登录需要**组**来访问资源 → 删组会让保留的清理进程**失去权限** |

**有测试 4 个：**
- `group_removed_when_clean_and_no_retained`
- `group_retained_when_retained_logons_exist`
- `group_retained_when_earlier_steps_failed`
- `retained_sid_not_in_managed_does_not_block_group_removal`

**破坏场景②③ → 各导致 2 个和 4 个测试失败 ✅**

### 3.1 ★★ 条件②的一个细节

**只看「保留的 SID 是否在**受管**账号里」。**

**〔为什么〕** 组里只有受管账号；别的账号的保留登录不影响组。

**有测试专门验证这一点。**

---

## 四、★★ `NotFound` → 跳过，不是失败

**codex `:130`：**
```rust
Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
    report(&format!("skipping {directory}: not found"));
}
```

**〔为什么〕** 若当成失败 → **第二次运行卸载就会报错**（已经删过了）。

**〔★ 但只对目录类步骤〕**
若「删用户」返回 `NotFound` → 那是**真的有问题**（账号该在而不在）→ 算失败。

**有测试 2 个 + 破坏场景④⑤。**

---

## 五、★★★ 两阶段与回滚

### 5.1 `#[must_use]`（照抄 codex `:56`）

```rust
#[must_use = "finish cleanup or leave the sandbox accounts disabled with their protections intact"]
pub struct PreparedUninstall { ... }
```

**〔为什么必须〕**
若 prepare 了但不 finish → **账号被禁用，但资源还在** →
用户无法用沙箱，**也无法重新安装**（账号已禁用）。

### 5.2 ★★★ 失败必须回滚（codex `:86`）

```rust
if let Err(error) = users.disable().and_then(|()| { ... processes::stop(...) }) {
    errors.push(...);
    // No network protections have been removed, so failed preparation can restore these flags.
    if let Err(error) = users.restore() { errors.push(...); }
    return Err(...);
}
```

**〔为什么可以回滚〕**
codex 注释：**"No network protections have been removed"** ——
prepare 阶段**没删任何资源**，只是禁用 + 停进程。

### 5.3 ★★★ 三种失败的处置（我方细分）

| 失败点 | 是否回滚 | 为什么 |
|---|---|---|
| **获取锁** | ❌ 不回滚 | 什么都没改 |
| **禁用账号** | ❌ 不回滚 | 什么都没改 |
| **停进程** | ✅ **必须回滚** | 账号已禁用，但没删资源 |

**〔★ 若回滚也失败 → 报告「危险状态」〕**
```
★★★ 停进程失败：xxx，且回滚也失败：yyy ——
账号处于禁用状态，需要手动恢复
```

**〔为什么必须明说〕**
用户既不能用沙箱，也不能重装 → **必须告知需要手动处理**。

**有测试 5 个 + 破坏场景⑥⑦。**

---

## 六、★★★★★ 我方新增的第 8 步：撤 ACL grants

### 6.1 codex 为什么不需要

**codex 的 ACL 授权对象是 `CodexSandboxUsers` 组** →
删组 → 组里的 ACE 自动变成「未知 SID」→ **实际失效**。

### 6.2 我方为什么必须撤

**我方 A8 的授权用 capability SID**（workspace 派生 + temp 派生），
**不依赖组** → 删账号/组**不会**让 capability SID 的 ACE 失效。

**〔后果：真实污染〕**
```text
卸载后，工作区目录上还留着：
  DENY Everyone FILE_DELETE_CHILD      ← D1
  GRANT S-1-4-x-y （capability SID）    ← D3
  Low 完整性标签                        ← D2
→ 用户的目录上永久留着我们的 ACL 变更
```

### 6.3 ★★★ 这暴露了 A8 的一个设计缺口

**A8 的授权记录（`standingPaths` / `revocablePaths`）是内存态。**
→ 卸载时需要知道「当初授过哪些路径」→ **必须持久化**。

**→ 本项补上 `GrantedPaths`（`granted_paths.json`）。**

### 6.4 `GrantedPaths` 的设计

```rust
pub struct GrantedPaths {
    pub version: u32,           // 便于将来迁移
    pub records: Vec<GrantRecord>,
}

pub struct GrantRecord {
    pub path: String,
    pub capability_sid: String,
    pub kind: GrantKind,        // Allow | Deny
}
```

**〔三条设计要点〕**
| 要点 | 为什么 |
|---|---|
| **`add` 幂等** | 同一记录重复添加只算一次（避免无限增长） |
| **同一路径可有 allow + deny** | 它们是**不同的 ACE** |
| **`unique_paths()` 去重** | 撤销时只需遍历一次路径 |

**〔读写〕** 原子写（tmp + rename，与 A7/I4/S4 一致）；畸形 → `Err`（不是空）。

**有测试 6 个 + 破坏场景⑪⑫。**

### 6.5 ★★ 步骤顺序

```rust
RevokeAclGrants  →  RemoveUsers  →  RemoveGroup
```

**〔为什么〕**
- **撤 ACL 必须在删账号之前** —— 否则 capability SID 失去意义但 ACE 仍留着
- **删组必须最后** —— 组的 ACE 依赖账号存在

**有测试 `step_order_is_correct` + 破坏场景⑨。**

---

## 七、测试（35 个）

| 组 | 数量 | 覆盖 |
|---|---|---|
| **步骤顺序** | 4 | 顺序正确（10 步）/ 名字唯一 / 目录步骤识别 / 不可逆步骤识别 |
| **★★★ 错误聚合** | 2 | **不短路**（9 步全执行 + 第 10 步条件跳过）/ **报全部失败** |
| **★★ NotFound** | 2 | 目录步骤 → 跳过 / 非目录步骤 → 失败 |
| **★★★★★ 条件删组** | 4 | 无保留无失败→删 / **有保留→不删** / **有失败→不删** / 非受管保留不阻止 |
| 报告语义 | 4 | 不可逆追踪 / 总结含失败 / 总结全成功 / 空报告 |
| **★★★ prepare 与回滚** | 7 | 成功返回守卫 / 锁失败不回滚 / 禁用失败不回滚 / **停进程失败回滚** / **回滚失败报危险** / 解释互不相同 / 完整流程 |
| ★ 完整流程 | 2 | prepare→finish / **prepare 失败不进入 finish** |
| **★ GrantedPaths** | 7 | 幂等 / allow+deny 并存 / 去重 / 往返 / 不存在→空 / **畸形→Err** / 清除 |
| ★ 我方步骤 | 1 | **撤 ACL 步骤存在且执行** |

---

## 八、破坏验证（`break-test-u1.cjs`）

**12 个破坏全部被捕获 + 无害改动通过**

| # | 破坏 | 抓到者 |
|---|---|---|
| **①** | **★★★★★ 短路（半卸载）** | **3 个测试** |
| **②** | **★★★★★ 总是删组** | 2 个测试 |
| **③** | **★★★★★ 从不删组** | **4 个测试** |
| ④ | `NotFound` 当成失败 | 1 个测试 |
| ⑤ | 非目录步骤的 `NotFound` 也跳过 | 1 个测试 |
| **⑥** | **★★★ prepare 失败不回滚** | 2 个测试 |
| **⑦** | **★★★ 回滚失败报成成功** | 1 个测试 |
| **⑧** | **★★★ 撤 ACL 步骤缺失** | **4 个测试** |
| ⑨ | 撤 ACL 排在删账号之后 | 1 个测试 |
| ⑩ | 报告只记第一个失败 | 1 个测试 |
| ⑪ | `GrantedPaths` 不幂等 | 1 个测试 |
| ⑫ | `GrantedPaths` 畸形当空 | 1 个测试 |
| ⑬ | 只改注释 | ✅ 不误报 |

### 8.1 ★★ 一个测试期望值的修正

**`finish_continues_after_failure` 第一版期望「10 步全被调用」→ 实测 9 步。**

**〔为什么是 9〕**
第 10 步 `RemoveGroup` 在「前面有失败」时被**条件跳过** →
不调用后端（因为不该真删组）。

**→ 这是正确行为，测试期望值错了。**

**〔修正后的断言验证两件事〕**
① 前 9 步都执行了（没短路）
② 第 10 步被正确地条件跳过
③ **报告里仍记录全部 10 步**

---

## 九、构建产物检查

```text
[1] build --release    exit 0
[2] jlc-sandbox.exe (226 KB)
[3] --recon: exit=0, 612 字节
[4] lib 单测 672 passed
    no_reparse 集成 6 passed
    acl_mutex 集成 5 passed
[5] 系统完整性 + ★ U1 特有检查
    TEMP ACL 完整: ✅
    无残留 UAC 进程: ✅
    测试临时目录无残留: ✅
    U1 纯编排不创建系统对象: ✅
    项目目录无 granted_paths.json 误建: ✅
```

---

## 十、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| **★★★ 真实的账号删除（`NetUserDel`）** | ⚠️ **未实现** —— 本项只做编排逻辑 |
| **真实的 `DeleteProfileW`** | ⚠️ 未实现（需提权 + profile 未加载） |
| **真实的 WFP 对象删除** | ⚠️ 未实现（W1 有 `delete_filter_by_id`，但未与 U1 接线） |
| **真实的 ACL 撤销** | ⚠️ 未实现（A8 有 `revoke`，但 `GrantedPaths` 的消费方未接线） |
| **`validate_current()` 的真实账号身份校验** | ⚠️ **未实现**（codex `:112` 有，我方跳过） |
| **提权检测** | ⚠️ 未实现（codex `:28` `is_elevated()`） |
| **安装锁（`acquire_sandbox_setup_lock`）** | ⚠️ 未实现（codex `:78`，我方用 trait 抽象但无真实实现） |
| **COM 初始化** | ⚠️ 未实现（codex `:35` `CoInitializeEx`，WFP 需要） |

### 10.1 ★★★ 本项的真实边界

**U1 只做「编排逻辑」：两阶段结构 + 错误聚合 + 条件删组 + 回滚 + 持久化授权记录。**

**〔能验证什么〕**
- ✅ 步骤顺序（10 步的正确次序）
- ✅ **不短路**（全部失败都报）
- ✅ **条件删组的两个条件**
- ✅ `NotFound` 的语义区分
- ✅ prepare 的三种失败处置 + 回滚
- ✅ **我方新增的撤 ACL 步骤**
- ✅ `GrantedPaths` 的幂等/去重/畸形检测

**〔不能验证什么〕**
- ❌ 任何真实系统操作（删账号/删 profile/删 WFP/撤 ACL）
- ❌ 提权检测
- ❌ 安装锁
- ❌ `validate_current()` 的账号身份校验

### 10.2 ★★ 与 codex 的三处差异（如实记录）

| # | codex | 我方 | 理由 |
|---|---|---|---|
| **1** | `validate_current()`（`:112`） | ❌ **未实现** | 需要真实账号查询（提权）→ 无法验证 |
| **2** | `is_elevated()` + 安装锁 | ⚠️ 抽象但无真实实现 | 需要真实 API |
| **3** | `CoInitializeEx`（COM） | ❌ 未实现 | WFP 需要 COM，但本项不做真实 WFP 删除 |

**〔这三处都是「需要提权/真实系统」的部分 → 按惯例标 INCONCLUSIVE。〕**

### 10.3 ★★★★★ 本项最大的产出：发现了 A8 的一个真实缺口

**A8 的 ACL 授权记录是内存态 → 卸载时无法知道「当初授过哪些路径」。**

**→ 本项补了 `GrantedPaths`（持久化）。**

**〔但仍是半成品〕**
`GrantedPaths` 的**写入方**（A8 授权时）和**消费方**（U1 撤销时）**都未接线**。
→ **需要后续把 A8 的 `AclWriteGrant` 与 `GrantedPaths::add` 接起来。**

**→ 这是下一个明确的动作。**

---

## 十一、下一步

**剩余 1 项：W3（persistent 规则）。**

**另外必须做的接线**（本项发现的缺口）：
- A8 授权时写 `GrantedPaths`
- U1 撤 ACL 时读 `GrantedPaths`
