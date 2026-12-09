# G5 实现日志：提权场景的 `.sandbox-bin/` ACL（WRITE_DAC）

**日期**：阶段二第 55 项（**最后一个原始缺口**）
**来源缺口**：**G5**（`H1 的 .sandbox-bin/ 保护 ACL 未在提权场景验证` → `提权创建的目录可能非提权无法改 ACL`）
**源码依据**：`codex-rs/windows-sandbox-rs/src/`
- **`setup_provisioning.rs:932`**（`lock_sandbox_bin_dir`）
- **`:936`**（★★★★★ 注释：`The owner's unelevated refresh must be able to reapply this protected DACL.`）
- `:937-946`（`lock_sandbox_dir` 的两组 mask）
- **`:942`**（沙箱用户：`FILE_GENERIC_READ | FILE_GENERIC_EXECUTE`）
- **`:943`**（真实用户：`FILE_GENERIC_READ | FILE_GENERIC_WRITE | FILE_GENERIC_EXECUTE | DELETE | WRITE_DAC`）
- `:944`（`DirectoryAcl::ApplyProtected`）
- **`acl_tests.rs:176-193`**（两个断言，正好是 G5 的验收）
- `setup.rs:191-192`（`sandbox_bin_dir`）

---

## 一、★★★★★ codex 的注释直接回答了 G5

**`setup_provisioning.rs:936`：**

```rust
// The owner's unelevated refresh must be able to reapply this protected DACL.
lock_sandbox_dir(
    &sandbox_bin_dir(&payload.codex_home),
    &payload.real_user,                                  // ← ★ 真实用户
    sandbox_group_sid,
    GRANT_ACCESS,
    FILE_GENERIC_READ | FILE_GENERIC_EXECUTE,            // :942 沙箱用户
    FILE_GENERIC_READ | FILE_GENERIC_WRITE
        | FILE_GENERIC_EXECUTE | DELETE | WRITE_DAC,     // :943 ★ 真实用户（含 WRITE_DAC）
    DirectoryAcl::ApplyProtected,
    payload.mode,
)
```

**〔★★★★★ G5 的本质〕**
提权进程创建的 `.sandbox-bin/`，其 **owner 是 Administrators** →
非提权进程**默认不能**改它的 DACL（`SetNamedSecurityInfoW` 会 `ERROR_ACCESS_DENIED`）→
**helper 更新 / ACL 修复 / 卸载全部失败**。

**〔★ codex 的解法〕**
**在提权时就把 `WRITE_DAC` 授给真实用户** →
后续非提权刷新仍能重写 DACL。

---

## 二、★★★★★ codex 的测试就是 G5 的验收（`acl_tests.rs:176-193`）

```rust
// ★ 真实用户必须能改 DACL
assert!(path_mask_allows(&sandbox_bin, &[real_psid], WRITE_DAC, true)
    .expect("owner ACE permits refreshing the bin DACL"));

// ★ 沙箱用户不能改 DACL
assert!(!path_mask_allows(&sandbox_bin, &[sandbox_group_psid], WRITE_DAC, true)
    .expect("sandbox cannot change the bin DACL"));
```

**〔★★★ 这两条断言抓住了 G5 的两面〕**
- **正面**：owner 能重写 → 非提权刷新可行
- **反面**：沙箱不能重写 → 沙箱内程序不能篡改

**→ 我方实现必须同时满足这两条。**

---

## 三、★★★★★ 我方缺的确切位置

**〔现有 `acl_win.rs:527`〕**
```rust
ea.grfAccessPermissions = crate::acl_grant::FILE_GENERIC_RWX;   // ← 单一权限集
```

**〔问题〕** 我方只授**一个**权限集给**一个** SID；
codex 授**两套不同权限**给**两个不同 SID**。

**→ 我方缺的是「真实用户额外授 `WRITE_DAC`」这个模型。**

---

## 四、★★★★★ 实现：三个新结构

### 4.1 `WRITE_DAC` / `DELETE` 常量

```rust
pub const WRITE_DAC: u32 = 0x0004_0000;
pub const DELETE: u32 = 0x0001_0000;
```

**〔★ 复用已有常量〕** `FILE_GENERIC_READ` / `FILE_GENERIC_EXECUTE` 在 `acl_grant.rs:86/88` 已定义 → **直接复用，不重复定义**（第一版重复定义导致 E0428，已修）。

### 4.2 `BinDirAcl` —— 两套权限

```rust
pub struct BinDirAcl {
    pub real_user_sid: String,
    pub sandbox_group_sid: String,
}

impl BinDirAcl {
    pub fn real_user_mask(&self) -> u32 {
        FILE_GENERIC_READ | FILE_GENERIC_WRITE | FILE_GENERIC_EXECUTE | DELETE | WRITE_DAC
    }
    pub fn sandbox_group_mask(&self) -> u32 {
        FILE_GENERIC_READ | FILE_GENERIC_EXECUTE
    }
    pub fn sids_distinct(&self) -> bool { ... }
}
```

**〔★★★ 为什么沙箱用户绝不能有写权限〕**
沙箱里运行的是**不可信程序** →
若能写 `.sandbox-bin/` → 它可以替换 helper 二进制 →
**下次提权执行时跑的是沙箱里植入的恶意 exe**。

**〔★★ 为什么不直接「让真实用户成为 owner」〕**
提权创建的目录 owner 默认是 Administrators →
也可以显式设 owner 为真实用户 → 但那样**沙箱用户如果有 administrator 组成员就能抢** → **更危险**。
**→ 授 `WRITE_DAC` 比改 owner 更保守。**

### 4.3 `judge_bin_dir_acl` —— 判定门禁

```rust
pub enum BinAclVerdict {
    Correct,
    OwnerCannotRewrite,      // ★ G5 的缺陷
    SandboxCanRewrite,       // ★★★★★ 安全风险
    BothCanRewrite,
    SameSid,
}
```

**〔★★★★★ 为什么需要这个门禁〕**
「授了 `WRITE_DAC`」是**代码意图**；
「ACL 里真的有这个位」是**实际状态** ——
两者可能不一致（ACE 被其它工具覆盖 / 继承顺序问题 / 提权路径没走到）。
**→ 必须读回验证。**

**〔★★★ 判定优先级〕**
1. **`SameSid` 最先** —— 配置错误，无法区分权限
2. **沙箱能改** 优先于 owner 判定 —— **危险程度更高**
3. **owner 不能改** —— G5 的缺陷
4. 否则 `Correct`

---

## 五、测试（950 个，新增 11 个）

| 组 | 数量 | 覆盖 |
|---|---|---|
| **★★★★★ 常量正确性** | 1 | **`WRITE_DAC = 0x00040000`** / `DELETE` / 两位不同 |
| **★★★★★ `real_user_mask`** | 1 | **必须含 `WRITE_DAC`** / 含 `DELETE` / 含读+写+执行 |
| **★★★★★ `sandbox_group_mask`** | 1 | **绝不能有 `WRITE_DAC`** / **绝不能删** / **排除共享位后无写** / 有读+执行 |
| **★★★★ 两套权限关系** | 1 | 必须不同 + 真实用户是**超集** |
| **★★★ SID 区分** | 1 | 同 SID 检出 / 不同 SID 通过 / 大小写不敏感 |
| **★★★★★ 判定** | 5 | Correct / **OwnerCannotRewrite** / **SandboxCanRewrite** / 优先级 / SameSid 优先 |
| **★★★ 解释质量** | 2 | 五种解释互不相同 / 只有 Correct 算通过 |

### 5.1 ★★★★★ 一个实测发现的坑（再次复用）

```rust
const SHARED: u32 = 0x0012_0000;   // READ_CONTROL | SYNCHRONIZE
let write_unique = FILE_GENERIC_WRITE & !SHARED;
assert_eq!(mask & write_unique, 0);
```

**〔为什么不能直接 `mask & FILE_GENERIC_WRITE == 0`〕**
`FILE_GENERIC_WRITE` 含 `READ_CONTROL | SYNCHRONIZE`（共享位）→
沙箱用户有**读**权限 → 该位非零 → **误判为有写权限**。

**→ 必须排除共享位。这是本项目第 4 次遇到这个坑（前几轮已记录在案）。**

---

## 六、破坏验证（`break-test-g5.cjs`）

| # | 破坏 | 期望 |
|---|---|---|
| **①** | **`WRITE_DAC` 值写错（0x4 = DELETE）** | 抓到 |
| **②** | **`real_user_mask` 丢掉 `WRITE_DAC`**（G5 回归） | 抓到 |
| **③** | **`sandbox_group_mask` 加了 `WRITE_DAC`**（安全漏洞） | 抓到 |
| **④** | **`sandbox_group_mask` 加了写权限** | 抓到 |
| **⑤** | `sids_distinct` 恒 true | 抓到 |
| **⑥** | **judge 忽略沙箱 `WRITE_DAC`** | 抓到 |
| **⑦** | **judge 忽略 owner `WRITE_DAC`** | 抓到 |
| **⑧** | judge `SameSid` 优先级失效 | 抓到 |
| ⑨ | 只改注释 | 不误报 |

**〔★★★ 场景②和⑦是 G5 的**核心回归**〕**
它们破坏的正是「真实用户能不能重写 DACL」——
**若这两条抓不到，G5 就等于没修。**

---

## 七、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| **★★★★★ 真实提权场景未实测** | ⚠️ **当前环境未提权** → 无法真实创建「owner=Administrators」的目录 |
| **★★★★ `lock_sandbox_dir` 的实际调用** | ⚠️ **未接线** —— `BinDirAcl` / `judge_bin_dir_acl` 还没有调用方 |
| **★★★ 真实 ACL 读回** | ⚠️ 未实现（需要 `GetNamedSecurityInfoW` 读 mask） |
| **★★ `ApplyProtected` 的时机** | ⚠️ codex 在 `lock_sandbox_dir` 里做 → 我方已有 `apply_protected_sddl`（G3 轮）但未在此处用 |

### 7.1 ★★★★★ 必须诚实标注的状态（本项最重要）

**G5 的原文是「**未在提权场景验证**」—— 而本项**仍然无法在提权场景验证**。**

**〔为什么〕**
```
当前环境：NotElevated（多轮实测确认）
→ 无法创建「owner = Administrators」的目录
→ 无法真实观察「非提权改 DACL 失败」
→ 无法真实验证「授了 WRITE_DAC 后能改」
```

**〔所以本项做的是〕**
- ✅ **权限模型**（两套 mask）+ **常量正确性** + **判定逻辑** —— 全部纯逻辑，可完整测试 + 破坏验证
- ❌ **真实提权场景的端到端** —— **无法实测**

**〔★★★ 这与 G9-verify / G10-wire / G4-wire 是**同一类**标注，
但 G5 更严重：它的**整个存在理由**就是提权场景。〕**

**〔★ 能做什么代替实测〕**
1. **常量与 mask 的精确对照** —— 逐位比对 codex `:942/:943` ✅ 已做
2. **判定逻辑的完整覆盖** —— 4 种错误状态都能检出 ✅ 已做
3. **破坏验证证明测试能抓回归** ✅ 已做（9 个）

**〔★ 做不到的〕**
**「提权创建 → 非提权刷新」这条真实链路，一次都没有跑过。**

---

## 八、阶段二进度：**原始缺口全部完成**

| 缺口 | 状态 |
|---|---|
| G1-partial / G3 / G6 / G7 / G8 / G9 / G10 / G14 / G15 | ✅ 已修复 |
| **G4** | ✅ 已修复（机制）→ `G4-wire` |
| **G5** | ✅ 已修复（模型）→ **提权实测仍缺** |
| G2 / G11 / G12 / G13 / G13-read / G13-read-write / revoke-deny / codex-916-branch | ✅ 已修复 |

**〔★★★★★ 「49 项实现」+ 18 个缺口修复 = 阶段二主体完成。〕**

---

## 九、遗留缺口汇总（全部是「接线/环境」类）

| # | 缺口 | 性质 | 能否在本环境解决 |
|---|---|---|---|
| **G5-elevated** | 提权场景端到端未实测 | **环境限制** | ❌ 需提权 |
| **G4-wire** | 哈希未注入 + 门禁无调用方 | 接线 | ✅ 可做（需打包流程） |
| **G9-verify** | WFP 读回校验未实现 | 接线 | ❌ 需提权装规则 |
| **G10-wire** | `wait_for_complete_frame` 无调用方 | 接线 | ✅ 可做 |
| **G8-fqdn** | `USERDNSDOMAIN` 死代码 | 清理 | ✅ 可做 |

**→ 下一步：G10-wire（最容易见效的接线）。**
