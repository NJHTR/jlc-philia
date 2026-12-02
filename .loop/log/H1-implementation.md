# H1 实现日志：helper 物化

**日期**：阶段二第 25 项（第 3 层第 1 项）
**设计文档**：`.loop/fusion/design/H1.md`（631 行）
**源码依据**：`codex-rs/windows-sandbox-rs/src/helper_materialization/copy.rs`（106 行）
- `:19`（`copy_from_source_if_needed`）
- `:29`（`NamedTempFile::new_in(destination_dir)` —— **关键**）
- `:60`（`std::io::copy`）
- `:69`（删除旧目标 + rename）
- `:86`（`destination_is_fresh`）

---

## 一、★★★★★ 本项最关键的实测发现

### 1.1 实测（`probe_copy_acl` + `icacls`，此前已跑）

**`fs::copy` 在 Windows 上会复制源文件的 security descriptor** →
目标文件继承**源文件的 ACL**，而不是目标目录的 ACL。

**→ codex 的注释是准确的。我原本以为「fs::copy 不复制 ACL」是错的。**

### 1.2 为什么这决定了实现方式

**错误的做法：**
```rust
fs::copy(source, destination)?;   // ← 会复制源文件的 ACL！
```
**若源文件 ACL 宽松（Everyone 可写），复制后仍然宽松 → 物化完全失去意义。**

**codex / 我方的正确做法：**
```rust
let temp_path = unique_temp_path(temp_dir, destination);   // ← 在目标目录里
let temp_file = OpenOptions::new().create_new(true).open(&temp_path)?;
stream_copy(&mut source_file, &mut temp_file)?;            // ← 流式写，不碰 SD
fs::rename(temp_path, destination)?;
```

**→ `create_new(true)` 创建的文件继承**父目录**的 ACL（不复制任何源 ACL）。**

---

## 二、★★★ 两种运行时的**相反**策略（照 codex）

| 运行时 | 策略 | 理由 |
|---|---|---|
| **`Registered`**（MSIX/应用包） | **不复制、不查 PATH，找不到就失败** | 包完整性由系统保证 |
| **`Legacy`/CLI** | **复制到 `.sandbox-bin/`** | 源目录可能不可靠 |

**codex 源码注释（`helper_materialization.rs:54`）：**
> "Missing packaged helpers must fail rather than search PATH or create a copy."

**→ 我方实现了两种策略，`Registered` 找不到时**必须失败**。**

**有测试 `registered_runtime_fails_when_missing`
（断言错误含「必须失败」或「不查 PATH」）+ 破坏场景①。**

---

## 三、★★★ 新鲜度检查（照 codex）

```rust
pub fn destination_is_fresh(source: &Path, destination: &Path) -> Result<bool, String> {
    // ① 目标不存在 → 不新鲜
    // ② 大小不同 → 不新鲜
    // ③ 目标 mtime >= 源 mtime → 新鲜
}
```

**〔★ 为什么不哈希〕**
· 哈希要读整个文件（helper 可能几 MB）→ 慢
· 大小 + mtime 足够判断「是否同一版本」
· **不保证字节相同** —— 若攻击者能改成相同大小 + 相同 mtime → 绕过
  **→ 但这不是安全边界**（安全边界是目录 ACL）

**有测试 4 个（不存在/大小不同/同大小更新/源缺失）+ 破坏场景③④。**

---

## 四、★★★ 唯一的命名陷阱：临时文件必须在目标目录

### 4.1 为什么这是「本项最关键的安全属性」

| 临时文件位置 | 继承的 ACL | 结果 |
|---|---|---|
| **目标目录**（`.sandbox-bin/`） | **目标目录的 ACL**（严格） | ✅ 正确 |
| CWD | **CWD 的 ACL**（可能宽松） | ❌ **物化失去意义** |

### 4.2 ★★★ 破坏验证暴露的真实缺口（已补）

**第一版测试只测 `unique_temp_path` 函数本身** →
破坏改的是**调用处** → 函数没变 → **测不到**。

**〔修正〕**
抽出 `temp_dir_for(destination)` —— 它就是「复制时临时文件的目录」。
测试断言 `temp_dir_for(dst) == dst.parent()`。

**〔补完后的效果〕**
破坏 `temp_dir_for` 的返回值 → **3 个测试失败**（`temp_file_is_created_inside_destination_dir`
/ `temp_dir_for_rejects_parentless_path` / `copy_uses_temp_dir_for_not_cwd`）。

**★ 这是「测函数 vs 测调用处」的经典陷阱。**

---

## 五、测试（26 个）

| 组 | 数量 | 覆盖 |
|---|---|---|
| 常量 | 1 | `.sandbox-bin` ≠ `.sandbox` |
| 新鲜度 | 4 | 不存在 / 大小不同 / 同大小更新 / 源缺失报错 |
| 复制 | 9 | 创建内容 / 复用 / 源变重复制 / 建目录 / 不留 tmp / 源缺失清理 / 空文件 / 大文件 / 无父目录 |
| **运行时策略** | 5 | **Registered 用源路径** / **Registered 找不到失败** / Legacy 物化 / Legacy 复用 / 路径 |
| **补充（覆盖缺口）** | 3 | **只改 mtime 也重复制** / **temp_dir == 目标目录** / **CWD 无 tmp 残留** |
| 其它 | 4 | temp_dir 拒绝无父目录 / ACL 注记 |

---

## 六、破坏验证（`break-test-h1.cjs`）

**6 个被抓到 + 1 个符合预期不可观测 + 无害改动通过 + 文件完整性通过**

| # | 破坏 | 结果 |
|---|---|---|
| **①** | **Registered 找不到时不失败** | ✅ `registered_runtime_fails_when_missing` |
| **②** | **Registered 也走复制（违反策略）** | ✅ `registered_runtime_uses_direct_source` |
| **③** | 新鲜度不检查大小 | ✅ `different_size_is_not_fresh` |
| **④** | 新颖度不检查 mtime | ✅ **补测试后抓到**（见 §6.1） |
| **⑤** | **用 `fs::copy` 而非流式** | ✅ **11 个测试失败** |
| ⑥ | 失败时不清理临时文件 | ✅ 符合预期（无「复制中途失败」场景） |
| **⑦** | **临时文件目录改到 CWD** | ✅ **补测试后抓到**（3 个测试） |
| ⑧ | 只改注释 | ✅ 不误报 |

### 6.1 ★★★ 两个补测试的原因

**场景④（不检查 mtime）第一版抓不到：**
`recopies_when_source_changes` 同时改了**大小** → 「大小不同」规则先命中 →
掩盖了 mtime 逻辑被破坏。

**→ 补 `recopies_when_only_mtime_changes_not_size`
（只改内容保持 4 字节长度，让 mtime 更新）→ 立即抓到。**

**场景⑦（临时文件位置）第一版抓不到：**
只测 `unique_temp_path` 函数本身，破坏改的是调用处。

**→ 抽出 `temp_dir_for` + 补 3 个测试 → 立即抓到。**

### 6.2 ★ 场景②的破坏方式修正

**第一版用 `SetupRuntime::Registered if false =>` → 破坏 match 穷尽性 → 编译失败。**

**→ 改成「把 Registered 分支体换成复制逻辑」→ 保持穷尽但行为错误。**

---

## 七、构建产物检查

```text
[1] build --release    exit 0
[2] jlc-sandbox.exe (226 KB)
[3] --recon: exit=0, 612 字节
[4] lib 单测 557 passed
    no_reparse 集成 6 passed
    acl_mutex 集成 5 passed
[5] 系统完整性 + ★ CWD 无 .tmp 残留
    TEMP 含继承标记 (I): ✅
    无残留 UAC 进程: ✅
    sandbox/ 下无 .tmp 残留: ✅
```

**〔★ 第 5 项第 3 条是本项新增〕**
H1 会在 CWD 建临时文件（若实现错误）→ 每次产物检查确认 CWD 无残留。

---

## 八、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| **★★★ `create_new` 是否真的不复制源 ACL** | ⚠️ **未实测**（我推断「流式写不碰 SD」，但没读目标文件的 SD 验证） |
| **目标的 ACL 是否真的是「目标目录继承」** | ⚠️ 未实测（需 `GetNamedSecurityInfoW`，属 A8 领域） |
| **真正对 helper 施加严格 ACL** | ⚠️ **未实现** —— 本项只做了「复制到我们自己的目录」，**没设 ACL** |
| `.sandbox-bin/` 目录本身的 ACL | ⚠️ 未设（应复用 I4 的保护 ACL） |
| **并发复制（多进程同时物化）** | ⚠️ 只有 rename 失败的重试逻辑，未真实测并发 |

### 8.1 ★★★★★ 一个必须明确指出的缺口

**H1 只做了「复制到 `.sandbox-bin/`」，但**没有给该目录设严格 ACL**。**

**〔这意味着什么〕**
`%LOCALAPPDATA%\.sandbox-bin\` 仍然继承 `%LOCALAPPDATA%` 的 ACL
→ **普通用户仍可写** → **物化的安全意义大部分没有实现**。

**〔为什么本项没做〕**
设 ACL 需要 `SetNamedSecurityInfoW`（A8 的实现）。
→ **A8 已实现（`apply_protected_sddl`），但 H1 没有接线。**

**〔→ 这是下一个必须做的接线动作〕**
在 `resolve_helper` 的 Legacy 分支里，复制完成后调用
`crate::acl_win::apply_protected_sddl(&bin_dir, &protected_sddl(user_sid))`。

**→ 但设 ACL 需要提权（实测 `SetNamedSecurityInfoW` 需管理员）**
→ 若 `.sandbox-bin/` 在用户可写目录下，我们可能**能**设（因为我们是 owner）。

**→ 标记 INCONCLUSIVE：未实测「能否对自己的目录设保护 ACL」。**

### 8.2 ★ 本项的真实定位

**已实现：**
- 复制逻辑（流式、临时文件在目标目录）
- 新鲜度检查
- 两种运行时策略
- 失败清理

**未实现：**
- **给 `.sandbox-bin/` 设严格 ACL** ← **关键安全缺口**

**→ 不能声称 H1「已提供 helper 安全性」。只能说「已提供物化机制，ACL 保护未接线」。**

---

## 九、下一步

**剩余 5 项：H2 / H3 / I6 / U1 / W3。**

**其中 H2（command-runner 独立进程）/ H3（elevated runner IPC）是关于 helper 架构的。**

**★ 但更重要的是：先补 H1 的 ACL 接线** —— 因为那是本项的核心安全意义。
