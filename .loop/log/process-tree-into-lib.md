# 进程树与脚本类型移入库（第 95 项）

**日期**：阶段二第 95 项
**来源缺口**：**`main-testable-logic`** —— `main.rs` 的纯逻辑测不了（bin，`--lib` 编译不到）
**源码依据**：无外部源码（本项目自身的架构缺口）

---

## 一、★★★★★ 缺口

| 函数 | 位置 | 行数 | 可测部分 |
|---|---|---|---|
| **`descendants_of`** | `main.rs:1511` | ~30 | **图遍历**（环安全/多子/深->浅） |
| **`classify_script`** | `main.rs:1292` | 14 | **纯字符串判断** |

**〔★★★★★ 两者都在 `main.rs`（bin）→ `cargo test --lib` 编译不到 → **测不了**。〕**

---

## 二、★★★★★ `descendants_of` 的可测/不可测拆分

### 2.1 原实现

```rust
fn descendants_of(root: u32) -> Vec<u32> {
    let procs = snapshot_processes();      // ← 不可测（依赖真实系统进程）
    let mut by_parent: HashMap<u32, Vec<u32>> = HashMap::new();
    for (pid, ppid) in procs { by_parent.entry(ppid).or_default().push(pid); }
    // ... DFS + 反转 ...                 // ← 纯逻辑，完全可测
    ordered
}
```

**〔★★★★ `snapshot_processes()` 是**唯一**不可测的部分。〕**

### 2.2 拆分后

```rust
// 库：纯逻辑（可测）
pub fn descendants_from_snapshot(snapshot: &[(u32, u32)], root: u32) -> Vec<u32>

// main.rs：只负责取快照
fn descendants_of(root: u32) -> Vec<u32> {
    descendants_from_snapshot(&snapshot_processes(), root)
}
```

**〔★★★★ 本项目**第 13 次**用「把不可观测的逻辑抽成可测纯函数」。〕**

---

## 三、★★★★★ 五条实现要点（每条都有测试）

| # | 要点 | 为什么 |
|---|---|---|
| **①** | **不含 root** | 调用方单独处理 root（或已经杀了） |
| **②** | **环安全**（`HashSet` 记录已访问） | PID 复用可能造环 → 不记录 → **死循环，整个沙箱挂住** |
| **③** | **多子进程都收**（`by_parent` 是 `Vec`） | 同一父的多个子 |
| **④** | **不存在的 root → 空**（不报错） | root 可能**已退出** |
| **⑤** | **自引用不把自己当后代** | 快照竞态可能读到 `ppid == pid` |

### 3.1 ★★★★★ 最关键的一条：**深 → 浅**

**〔★★★★★ 为什么必须深→浅〕**
杀进程树时**先杀子孙** ——
若先杀父进程，子进程会被**过继**给别的父进程 → **变成孤儿，杀不掉**。

**〔★★★ 测试 `simple_chain_is_deep_to_shallow`〕**
```rust
let snap = vec![(2, 1), (3, 2)];   // 1 <- 2 <- 3
assert_eq!(descendants_from_snapshot(&snap, 1), vec![3, 2], "★★★★ 深->浅");
```

---

## 四、★★★★ `classify_script` 的四条语义

| # | 语义 | 为什么 |
|---|---|---|
| **①** | **`.cmd` / `.bat` → Batch** | 需要 `cmd.exe` |
| **②** | **`.ps1` → PowerShell** | 需要 `powershell.exe` |
| **③** | **其它 → Native** | 直接 spawn |
| **④** | ★★★★★ **大小写不敏感** | Windows 路径不区分大小写 |

### 4.1 ★★★★★ 大小写不敏感的真实理由

**〔★★★★ 若只比较小写 → `NPM.CMD` 被判成 `Native` → 走 PE 加载器 → **失败**。〕**

**〔★★★ 实测证据（`main.rs` 原注释）〕**
```
npm --version      失败（argv[0] 无扩展名 → 被判 Native）
npm.cmd --version  成功
```

### 4.2 ★★★★ 扩展名必须在**末尾**

**〔★★★★ 若用 `contains(".cmd")`〕** `a.cmd.exe` 会被**误判成 Batch** →
走 `cmd.exe` → **失败**（它是 PE 可执行文件）。

**〔★★★ 测试 `extension_must_be_at_end` 钉住这一点。〕**

---

## 五、测试（1,250 个，新增 18 个）

### 5.1 `descendants_from_snapshot`（11 个）

| 测试 | 覆盖 |
|---|---|
| **★★★★★ `simple_chain_is_deep_to_shallow`** | **深→浅** |
| **★★★★★ `root_is_not_included`** | **不含 root** |
| `no_children_returns_empty` | 无子 |
| **★★★★ `root_not_in_snapshot_returns_empty`** | **已退出的 root** |
| `multiple_children_all_collected` | 多子 |
| **★★★★★ `deep_tree_collects_all_levels`** | **多层 + 最深在前** |
| **★★★★★ `cycle_does_not_hang`** | **环安全** |
| `self_parent_does_not_include_self` | 自引用 |
| `empty_snapshot_returns_empty` | 空快照 |
| **★★★★ `unrelated_processes_are_not_included`** | **不混入其它树** |
| `duplicate_pid_entries_are_deduped` | 去重 |

### 5.2 `classify_script`（7 个）

| 测试 | 覆盖 |
|---|---|
| `batch_extensions` | `.cmd` / `.bat` |
| `powershell_extension` | `.ps1` |
| `native_for_other_extensions` | 其它 |
| **★★★★★ `uppercase_extensions_are_batch`** | **大小写不敏感** |
| `full_paths_are_classified_by_extension` | 完整路径 |
| `empty_string_is_native` | 空串 |
| **★★★★★ `extension_must_be_at_end`** | **`a.cmd.exe` 是 Native** |

---

## 六、破坏验证（`break-test-ptree.cjs`）

| # | 破坏 | 预期 |
|---|---|---|
| **①** | **去掉 `ordered.reverse()`**（浅→深 = 错的杀顺序） | 捕获 |
| **②** | **root 也被收进结果** | 捕获 |
| **③** | **去掉环守卫**（无限循环） | 捕获 |
| **④** | **`classify_script` 不转小写** | 捕获 |
| **⑤** | **`ends_with` → `contains`** | 捕获 |
| ⑥ | 只改注释 | 不误报 |

**〔★★★★ 另外验证接线〕** `main.rs` 用库 / `descendants_from_snapshot` / 无本地 enum / 无本地 classify

---

## 七、遗留

| 项 | 说明 |
|---|---|
| **★★★ `snapshot_processes()` 仍不可测** | ⚠️ 依赖真实系统进程 —— **这是有意保留的不可测边界** |
| **★★★ `resolve_script_command` 仍无测试** | ⚠️ 依赖 `probe_with_pathext`（真实文件系统） |

### 7.1 ★★★★★ 如实标注

**〔做到〕**
- `descendants_from_snapshot`（纯图遍历）+ `classify_script` + `ScriptKind` 移入库
- **18 个测试**（11 + 7）
- `main.rs` 缩减 **875 字节**
- **1,250 个 Rust 测试全过**

**〔★★★★ 没做〕**
**`snapshot_processes()` / `probe_with_pathext` 的测试** ——
它们依赖**真实系统状态**（进程列表 / 文件系统）→ **是有意保留的不可测边界**。

**〔★★★ 但「拿到快照之后的所有逻辑」现在**完全可测** —— 那是真正会出 bug 的部分。〕**
