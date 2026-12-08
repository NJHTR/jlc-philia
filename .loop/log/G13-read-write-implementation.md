# G13-read-write 实现日志：D2 写入 + root 保护

**日期**：阶段二第 43 项
**来源缺口**：**G13-read-write**（D2 的写入未实现，需先接 A12 的 `root_guard`）
**源码依据**：
- `codex-rs/windows-sandbox-rs/src/acl.rs:991`（**`ensure_handle_is_not_filesystem_root`**）
- `:1005-1009`（判据：`length != 1 || buffer[0] != b'\\'`）
- `:916`（失败的 `WRITE_DAC` 打开后，`Read` 走 read-handle 再检查一次）
- `:926`（成功的句柄也要检查）
- `:1022`（`add_deny_read_ace` → `add_deny_ace(path, psid, DenyAceKind::Read)`）
- `:914`（`ensure_handle_is_not_filesystem_root` 的错误消息："refusing to apply a deny-read ACE to filesystem root"）

**我方复用**：
- `sandbox/src/root_guard.rs:42`（`looks_like_filesystem_root`）
- `sandbox/src/root_guard.rs:84`（`ensure_handle_is_not_root`）
- `sandbox/src/root_guard.rs:130`（`ensure_file_is_not_root`）

---

## 一、★★★ 修的是什么

**之前 `write_deny_ace` 对 `Read` 直接返回 `Err("未实现")`。**

**〔为什么不能直接实现〕**
在**文件系统根**上设 `deny-read` → **整个盘不可读** → 系统近乎瘫痪。

**→ 必须先有 root 保护。**

---

## 二、★★★★★ 双层防线（我方对 codex 的加固）

### 2.1 codex 只有一层

```rust
// acl.rs:926
if matches!(kind, DenyAceKind::Read) {
    ensure_handle_is_not_filesystem_root(&handle, path)?;
}
```

**→ 句柄级检查（`GetFinalPathNameByHandleW` 拿真实路径）。**

### 2.2 我方加了两层

```rust
/* ★★ ① 词法早拒 —— 在打开句柄之前 */
if crate::root_guard::looks_like_filesystem_root(path) {
    return Err(format!("★★★ 拒绝在文件系统根上设 Deny ACE: {} ..."));
}

/* ★★★ ② Read 的句柄级保护（照 codex :916/:926） */
if kind == crate::deny_ace::DenyAceKind::Read {
    let file = std::fs::File::open(path)...;
    crate::root_guard::ensure_file_is_not_root(&file, path)?;
}
```

### 2.3 ★★★ 为什么两层都要（互补，不是重复）

| 防线 | 强项 | 弱点 |
|---|---|---|
| **① 词法** | 快（不打开句柄）、早失败 | **可能被 junction/symlink 绕过** |
| **② 句柄** | 用真实路径识破 junction | 需要打开句柄（慢） |

**〔具体场景〕**
`C:\Temp\link-to-root`（一个指向 `C:\` 的 junction）：
- ① 词法上**不是根** → 放行
- ② 用 `GetFinalPathNameByHandleW` → 真实路径是 `\` → **拒绝**

**→ ① 拦不住的情况由 ② 兜底。**

### 2.4 ★★ 我方还对 Write 做了词法检查

**codex 只在 `Read` 上加保护**（因为它的 D1 只作用于工作区父目录，不会是根）。

**〔我方为什么 Write 也检查〕**
在根上设 `deny-write` 同样灾难（整盘不可写）。

**→ 防御性检查是免费的（一次位运算）。**

**破坏场景⑤（词法检查只对 Read 生效）→ 被抓。**

---

## 三、★★★ 幂等分支也要按 kind 分

```rust
|dacl, sid_ptr| unsafe {
    match kind {
        DenyAceKind::Write => dacl_has_write_deny_for_sid(dacl, sid_ptr),
        DenyAceKind::Read  => dacl_has_read_deny_for_sid(dacl, sid_ptr),
    }
}
```

**〔为什么必须分〕**
两个检测用**不同的掩码**（Write 8 位复合 vs Read `FILE_GENERIC_READ|GENERIC_READ_MASK`）。

**→ 用错会导致幂等判断错误 → 重复写 DACL 或漏写。**

**破坏场景③（Read 用 write 检测）→ 不可观测（见 §六）。**

---

## 四、测试（58 个，新增 4 个）

| 新增测试 | 覆盖 |
|---|---|
| **`write_deny_read_refuses_filesystem_root_lexically`** | ★★★★★ Read 拒绝根（`C:\` / `D:\` / `\\?\C:\`） |
| **`write_deny_write_also_refuses_filesystem_root`** | ★★★ Write 也拒绝根（**补破坏场景⑤ 的缺口**） |
| **`write_deny_read_on_normal_dir_proceeds_past_root_check`** | ★★★ 正常目录不被误拒 |
| **`write_deny_write_on_normal_dir_proceeds_past_root_check`** | ★ 对照 |

**〔★ 真正可执行的部分〕**
词法早拒的**全部测试**（不需要提权、不需要真实 DACL 写入）。
「正常目录不被误拒」也真实执行（然后因无提权失败在 `SetNamedSecurityInfoW`，但错误**不是**「文件系统根」）。

---

## 五、破坏验证（`break-test-g13rw.cjs`）

| # | 破坏 | 结果 |
|---|---|---|
| **①** | **去掉词法早拒** | ✅ **2 个测试** |
| **②** | 去掉 Read 的句柄级保护 | ✅ **符合预期不可观测**（见 §六） |
| **③** | Read 用 write 检测 | ✅ **符合预期不可观测**（见 §六） |
| **④** | **词法检查恒为真** | ✅ 进程异常（更严重） |
| **⑤** | **词法检查只对 Read 生效** | ✅ 进程异常（**补测试后抓到**） |
| ⑥ | 只改注释 | ✅ 不误报 |

### 5.1 ★★ 场景⑤ 暴露的真实测试缺口（已补）

**〔第一版为什么抓不到〕**
`write_deny_read_refuses_filesystem_root_lexically` **只测了 `Read`** →
把词法检查改成「只对 Read 生效」→ 测试仍通过 → **Write 的根保护没被测**。

**〔补的测试〕** `write_deny_write_also_refuses_filesystem_root` → 补完立即抓到。

### 5.2 ★★★ 场景②为什么不可观测

**两层防线：**
1. 词法早拒 —— **在打开句柄之前**
2. 句柄级检查

**测试用的都是**真实根路径**（`C:\` / `D:\`）→ ① 就已经拒绝 → 走不到 ②。**

**〔那 ② 有什么用〕** 防 junction/symlink 绕过（见 §2.3）。

**〔为什么没为 ② 写测试〕**
需要创建**指向 `C:\` 的 junction**，而且会把 deny ACE 写到真实根上 → **极度危险**。

**→ 不做，如实标注为 INCONCLUSIVE。**

---

## 六、★★★★★ 两次工程事故（都已修复）

### 6.1 splice 定位出错导致旧代码残留

**〔现象〕**
编译报 `unexpected closing delimiter`（943 行多余 `}`）。

**〔根因〕**
我的替换脚本用「大括号深度归零」定位函数结尾 ——
但 `write_deny_ace(` 的参数列表后面才是 `) -> Result<(), String> {`，
**深度在第 830 行（`&mut self,`）就误判为 0** → 只替换了 2 行 →
**旧函数体（900-929 行）残留为新代码之后**。

**〔修复〕**
先打印 899/900/928/929/930 行**确认边界**，再 `splice(899, 30)` 删除。

**〔教训〕用行号 splice 前必须打印边界确认 —— 这与上一轮「误删 mod tests 头部」是同一类事故。**

### 6.2 场景②⑤ 的判读需要区分「缺口」与「不可观测」

| 场景 | 分类 | 处置 |
|---|---|---|
| **⑤** | **真实测试缺口** | **补测试** |
| **②** | **双层防线导致不可观测** | 如实标注 |

**→ 不能把「不可观测」当成「缺口」硬补一个假测试。**

---

## 七、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| **★★★ 句柄级检查（`ensure_file_is_not_root`）的真实效果** | ⚠️ **未测试**（真实根路径已被词法拦；junction 场景未测） |
| **★★★ junction 指向根的真实行为** | ⚠️ 未测（需 `mklink /J` + 危险的真实根写入） |
| **★★ `SetNamedSecurityInfoW` 的真实写入** | ⚠️ 未执行（需提权） |
| **★★ D2 的实际读拦截效果** | ⚠️ 未验证（需提权 + 真实沙箱进程） |
| **codex `:916` 的失败分支** | ⚠️ codex 在 `WRITE_DAC` 打开失败时会用 read-handle 再检查一次 —— **我方未实现那个失败分支** |

### 7.1 ★★ 一个如实记录的差异

**codex `:909-923` 有一个我方没有的失败分支：**

```rust
Err(write_error) => {
    let read_handle = OpenOptions::new().access_mode(READ_CONTROL).open(path)?;
    if kind == Read {
        ensure_handle_is_not_filesystem_root(&read_handle, path)?;   // ← 用 read-handle 再查
    }
    if deny_ace_already_present(&read_handle, path, psid, kind)? {
        return Ok(false);                                            // ← 幂等判断
    }
    return Err(write_error).context(...);
}
```

**〔那是什么情况〕**
`WRITE_DAC` 打开失败（无权限）→ codex 用**只读句柄**再做两件事：
1. 检查是否是根（Read 时）
2. 检查 ACE 是否已存在（**幂等**）

**→ 若是「已存在」→ 返回 `Ok(false)` 而不是报错。**

**〔我方没实现〕** 我方的 `write_ace_with` 先读 DACL 判断幂等，再写 —— 若 `SetNamedSecurityInfoW` 因无权限失败，**直接报错**。

**〔实际影响〕**
· 我方：无提权时**报错**
· codex：无提权时**若 ACE 已存在则返回成功**

**〔哪个更正确〕**
codex 的做法更宽容（重复调用不会失败）。
**但本项未实现那个分支 → 如实标注为差异。**

---

## 八、下一步

**剩余缺口（8 个）：**
| # | 缺口 | 优先级 |
|---|---|---|
| **G11** | **W1 与 W3 安装编排未合并** | **高**（provider/sublayer 必须先建） |
| G3 | A7 状态文件未加保护 ACL | 中 |
| G5 | H1 提权场景 ACL | 中 |
| G6 | U1 `validate_current()` | 中 |
| G7 | U1 提权检测/安装锁/COM | 中 |
| G4 | S1 helper 签名校验 | 低 |
| G8 | S4 `COMPUTERNAME` 脱敏 | 低 |
| G9 | S4 错误码 24 vs 22 | 低 |
| G10 | H3 `wait_for_complete_frame` | 低 |

**~~G13-read-write~~ 本项已修复。**

**新增标注：codex `:916` 的失败分支未实现（见 §7.1）。**
