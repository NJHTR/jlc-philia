# G1 实现日志：A8 ↔ GrantedPaths 接线

**日期**：阶段二第 38 项（收尾接线第 2 项 = **最后一项**）
**来源缺口**：U1 发现的 **G1**（融合设计文档 §10.3.6）

---

## 一、★★★★★ 修的是什么缺口

### 1.1 缺口描述

**A8 的 `AclWriteGrant` 只记**内存态**（`standing` / `revocable`）→
进程重启后丢了 → **卸载无法撤销授权**。**

### 1.2 后果（真实污染）

卸载后，用户的工作区目录上永久留着：
```text
DENY Everyone FILE_DELETE_CHILD      ← D1
GRANT S-1-4-x-y （capability SID）    ← D3
Low 完整性标签                        ← D2
```

**〔为什么 codex 不需要撤 ACL〕**
它的授权对象是 `CodexSandboxUsers` **组** → 删组 → ACE 变「未知 SID」→ 实际失效。

**〔我方为什么必须撤〕**
A8 用 **capability SID**，不依赖组 → 删账号/组**不会**让 ACE 失效。

**→ 必须持久化「授过哪些路径」，卸载时读它逐个撤销。**

---

## 二、★★★ 接线（五个部分）

### 2.1 `GrantedPaths` 新增 `record_grant` / `forget_path`

```rust
/// 记录一次授权（读-改-写，原子）
pub fn record_grant(jlc_home, path, capability_sid, kind) -> Result<(), String> {
    let mut g = Self::load(jlc_home)?;
    g.add(GrantRecord { path, capability_sid, kind });
    g.save(jlc_home)
}

/// 撤销成功后删除该路径的记录
pub fn forget_path(jlc_home, path) -> Result<usize, String> { ... }
```

**〔★ 为什么每次都要读文件〕**
可能有多条授权、多次调用 → 不能只在内存里累积（进程可能中途崩溃）。
**→ 每次读最新、追加、写回 = 崩溃安全。**

### 2.2 `GrantedPaths` 新增 `remove` / `remove_all_for_path`

```rust
pub fn remove(&mut self, path, capability_sid, kind) -> bool
pub fn remove_all_for_path(&mut self, path) -> usize
```

**〔★ 为什么需要 `remove_all_for_path`〕**
一个路径上可能同时有 allow + deny 两条记录 → 撤销完该路径后应把两条都删掉。

### 2.3 ★★★★★ A8 的 `add()` 接线（**先写日志再授予**）

```rust
/*
 * ★★★★★ ③ G1 接线：**先写持久日志**，再记录内存态、再授予。
 *
 * 〔为什么持久日志也必须在授予之前〕
 * 与本模块既有的「先记录再授予」原则一致：
 * 若授予成功但日志没写 → **卸载时不知道有这个 ACE** → **永久泄漏**。
 * 反之若日志写了但授予失败 → 卸载时尝试撤销不存在的 ACE →
 * `decide_revoke` 会判 `SkipUnchangedAcl` → **无害**。
 */
if outcome == GrantOutcome::Added {
    if let Some(home) = &self.journal_home {
        GrantedPaths::record_grant(home, path, &self.write_sid, GrantKind::Allow)
            .map_err(|e| format!("写授权日志失败: {e}"))?;
    }
}
```

**〔★★★ 关键：只在 `Added` 时才记〕**
`SkipAlreadyGranted` → ACE 本来就有（**可能是别人加的**）→
**不该记成我们的** → 否则卸载会**撤销别人的授权**。

**有测试 `add_does_not_persist_when_already_granted` + 破坏场景⑧。**

### 2.4 A8 的 `dispose()` 接线（撤销成功后删记录）

```rust
} else if let Some(home) = &self.journal_home {
    /*
     * ★★★★★ G1 接线：撤销成功后**删除持久记录**。
     *
     * 〔为什么必须删〕
     * 若撤销成功但记录还在 →
     * ① 下次卸载会再撤一次（无害但脏）
     * ② 更糟：若该路径后来被别人授权 → **我们会误撤别人的 ACE**
     *
     * 〔★ 删除失败怎么办〕记为 failure —— 残留记录会导致下次误撤。
     */
    if let Err(e) = GrantedPaths::forget_path(home, &g.path) {
        failures.push(format!("撤销 {} 成功但删除授权日志失败: {e}", g.path.display()));
    }
}
```

**有测试 `dispose_forgets_persisted_record` + 破坏场景⑨。**

### 2.5 ★★★★★ U1 的 `revoke_persisted_grants`（第 8 步的真实实现）

```rust
pub fn revoke_persisted_grants(
    jlc_home: &Path,
    backend: &mut dyn RevokeBackend,
) -> Result<RevokeReport, String>
```

**三条关键语义：**

| # | 语义 | 为什么 |
|---|---|---|
| **①** | **路径不存在 → 跳过，不是失败** | 用户可能已删了那个目录 |
| **②** | **撤销成功后删记录** | 否则下次误撤别人 |
| **③** | **撤销失败 → 保留记录** | 否则**永久泄漏** |

**〔★ 还做了排序〕**
`records.sort_by(path then sid)` → 确定性，便于测试与排查。

**〔★ 不短路〕**
一条失败继续撤其它 → 与 U1 的「错误聚合」原则一致。

---

## 三、测试（732 个，新增 17 个）

### 3.1 U1 侧（11 个）

| 测试 | 覆盖 |
|---|---|
| `granted_paths_record_and_forget` | 记录 → 删除 |
| `record_grant_is_idempotent` | 重复记录不膨胀 |
| `forget_path_removes_all_kinds_for_path` | allow + deny 都删 |
| **`revoke_persisted_revokes_all_records`** | 全撤销 + 日志清空 |
| **`revoke_persisted_skips_missing_path`** | ★ 路径不存在 → 跳过 |
| **`revoke_persisted_keeps_record_on_failure`** | ★★★ 失败保留记录 |
| **`revoke_persisted_continues_after_failure`** | ★★ 不短路 |
| `revoke_persisted_handles_empty_journal` | 空日志 |
| **`revoke_persisted_is_deterministic`** | ★ 排序 |
| `revoke_persisted_passes_capability_sid` | ★ SID 传递 |
| `revoke_report_summary` | 报告语义 |

### 3.2 A8 侧（6 个）

| 测试 | 覆盖 |
|---|---|
| `with_journal_enables_persistence` | 默认不持久化 |
| **`add_persists_grant_to_journal`** | ★★★★★ 授权时写日志 |
| **`add_does_not_persist_when_already_granted`** | ★★★ 已有 ACE 不记 |
| `add_without_journal_does_not_touch_disk` | 默认不碰磁盘 |
| **`dispose_forgets_persisted_record`** | ★★★★★ 撤销后删记录 |
| `dispose_keeps_record_for_standing_paths` | ★ standing 记录保留 |

---

## 四、破坏验证（`break-test-g1.cjs`）

**9 个破坏全部被捕获 + 无害改动通过 + 双文件完整性通过**

| # | 破坏 | 抓到者 |
|---|---|---|
| **①** | **★★★★★ 撤销失败也删记录（永久泄漏）** | 2 个测试 |
| **②** | **★★★★★ 撤销成功后不删记录** | 2 个测试 |
| **③** | ★★ 路径不存在时算失败 | 1 个测试 |
| **④** | ★★ 短路 | 1 个测试 |
| **⑤** | ★★★ 不传 capability SID | 1 个测试 |
| ⑥ | ★ 不排序 | 1 个测试 |
| **⑦** | **★★★ A8 授权时不写持久日志** | **3 个测试** |
| **⑧** | **★★★ 已有 ACE 也记成我们的** | 1 个测试 |
| **⑨** | **★★★ A8 dispose 不删记录** | 1 个测试 |
| ⑩ | 只改注释 | ✅ 不误报 |

### 4.1 ★★★ 一个测试过滤器的缺陷（已修正）

**第一版破坏验证只跑 `--lib uninstall`** →
A8 侧的场景⑦⑧⑨ **全部「通过」**（其实是没跑到）。

**〔根因〕**
`cargo test --lib uninstall` 只运行名字含 `uninstall` 的测试 →
**`acl_grant` 的测试根本没跑** → A8 的破坏自然「无影响」。

**〔修正〕改为跑全量 `--lib`** → 三个场景立即被抓到（分别 3/1/1 个测试失败）。

**〔教训〕跨模块接线必须跑全量测试，模块过滤会漏掉一半。**

### 4.2 ★★★ 一个测试目录残留问题（已修正）

**产物检查发现 36 个残留**（`jlc-g1-*` 前缀）。

**〔根因〕**
`g1_home` 没有 sweep，且测试尾部的 `remove_dir_all` 在 `panic="abort"` 下**不执行**。

**〔修正〕** 加 `sweep_stale_g1_dirs()`（与其他模块一致：删 mtime 超过 1 小时的）。

**→ 残留归零。**

### 4.3 ★★ 一次文件结构被破坏的事故（已修复）

**移动测试块时误删了 `#[cfg(test)] mod tests { use super::*; }`** →
编译报 `unexpected closing delimiter`。

**〔根因〕**
我的移动脚本按 `#[cfg(test)]` 定位终点，然后 `slice(e+3)` 跳过三行 ——
但那三行就是 `mod tests` 的头部本身。

**〔修正〕** 补回那四行。

**〔教训〕用行号切片删除时，必须**打印**被删的内容再确认。**

---

## 五、构建产物检查

```text
[1] build --release    exit 0
[2] jlc-sandbox.exe (226 KB)
[3] --recon: exit=0, 612 字节
[4] lib 单测 732 passed
    no_reparse 集成 6 passed
    acl_mutex 集成 5 passed
[5] 系统完整性 + ★ G1 特有检查
    TEMP ACL 完整: ✅
    无残留 UAC 进程: ✅
    测试临时目录无残留: ✅
    ★ A8 有 with_journal: ✅
    ★ A8 add() 调 record_grant: ✅
    ★ A8 dispose() 调 forget_path: ✅
    ★ U1 有 record_grant: ✅
    ★ U1 有 forget_path: ✅
    ★ U1 有 revoke_persisted_grants: ✅
    ★ U1 有 RevokeBackend trait: ✅
    ★ 撤销失败保留记录（代码注释标志）: ✅
```

---

## 六、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| **★★★ `RevokeBackend` 的真实实现** | ⚠️ **未写** —— 需接 `acl_win` 的 `write_revoke_ace` |
| **真实撤销的系统调用** | ⚠️ 未执行（需提权） |
| **Deny ACE 的持久化** | ⚠️ 只做了 Allow 的接线；D1（`DENY Everyone`）不经过 `AclWriteGrant` |
| **`RevokeBackend` 与 A8 的 `AclBackend` 能否统一** | ⚠️ 未验证（两者签名不同：一个有 read_dacl，一个没有） |

### 6.1 ★★★ 一个必须说明的缺口

**D1（`DENY Everyone FILE_DELETE_CHILD`）的持久化没有接线。**

**〔为什么〕**
D1 不经过 `AclWriteGrant::add` —— 它是 `acl_win` 里的
`add_deny_write_ace`（codex `acl.rs:842`）。

**→ 本项只接了 **Allow**（D3）的持久化；**Deny**（D1）仍是内存态。**

**〔影响〕**
卸载后工作区目录上仍留着 D1 的 `DENY Everyone` ACE →
**用户删不掉自己的文件**（因为 Everyone 被 deny 了 `FILE_DELETE_CHILD`）。

**〔→ 这是 G1 的**部分**修复，如实记录为 G1-partial。〕**

---

## 七、★★★ 收尾状态

```text
阶段一（设计 loop）  ✅ 完成
阶段二（开发 loop）  ✅ 完成（38 项）
lib 单测            732 个
```

**已完成的接线：**
- ✅ **G2**（W1 filter 固定 key）
- ⚠️ **G1**（A8 ↔ GrantedPaths，**Allow 部分**）

**剩余缺口（如实记录）：**
| # | 缺口 | 影响 |
|---|---|---|
| **G1-partial** | **Deny ACE（D1）未持久化** | 卸载后用户删不掉自己的文件 |
| **G3** | A7 状态文件未加保护 ACL / 未用 no-reparse / 未接路径互斥 | 状态文件可被普通用户改 |
| **G4** | S1 helper 签名校验未实现 | helper 未被验证来源 |
| **G5** | H1 提权场景 ACL 未验证 | 提权目录可能非提权无法改 |
| **G6** | U1 `validate_current()` 未实现 | prepare/finish 之间账号可能被换 |
| **G7** | U1 提权检测/安装锁/COM 初始化未实现 | 真实卸载前置条件缺失 |
| **G8** | S4 `COMPUTERNAME` 脱敏未实现 | 机器名可能泄露 |
| **G9** | S4 错误码文档 24 vs 代码 22 | 已标注 |
| **G10** | H3 `wait_for_complete_frame` 未实现 | 阻塞读替代方案缺失 |
| **G11** | W1 与 W3 安装编排未合并 | provider/sublayer 必须先建 |
| **G12** | `RevokeBackend` 无真实实现 | 撤销无法真正执行 |
