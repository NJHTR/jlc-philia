# A12 实现日志：拒绝文件系统根

**日期**：阶段二第 3 项
**设计文档**：`.loop/fusion/design/A12.md`
**源码依据**：
- codex `deny_read_acl.rs:33-40`（词法判据）
- codex `acl.rs:989-1010` `ensure_handle_is_not_filesystem_root`（句柄判据）
- DSH `grant.ts` `assertTempOutsideWorkspace`

---

## 一、实现内容

**文件**：`sandbox/src/root_guard.rs`（约 440 行）

### 1.1 ★★★ 两层防护（照 codex 的结构）

| 层 | 函数 | 时机 | 依据 |
|---|---|---|---|
| **词法** | `looks_like_filesystem_root` | **装配阶段** | codex `deny_read_acl.rs:33-40` |
| **句柄** | `ensure_handle_is_not_root` | **施加 ACE 前** | codex `acl.rs:989` |

**〔我方改进：词法判据提前到装配阶段〕**
codex 只在施加 ACE 时才查（晚）。
我方在策略校验时就拒 —— 用户写 `workspace: "C:\\"` 会**立刻**得到清晰错误。

### 1.2 ★★★ 句柄判据的 2-u16 缓冲技巧

```rust
let mut buffer = [0u16; 2];
let length = GetFinalPathNameByHandleW(handle, &mut buffer, VOLUME_NAME_NONE);

if length == 1 && buffer[0] == b'\\' as u16 {
    return Err("拒绝把文件系统根当作授权目标...");
}
```

**〔为什么缓冲区故意太小〕**
- 非根路径 → 返回**所需长度**（> 2），我们**不必**知道具体值
- 根路径 → 只需 1 个字符，装得下 → 返回 1
- **→ 只区分「length == 1 且首字符是 `\`」与「其它」，不需要完整路径。最小分配。**

**〔`VOLUME_NAME_NONE` 的作用〕**
去掉卷名（`\\?\C:`），只留路径部分。根就是 `\`（1 个字符）。

**〔实测依据（`probe_finalpath`）〕**
- `C:\` + 2-u16 缓冲 → `length=1`，内容 `"\`
- 非根 → `length=32`（**大于缓冲，含 NUL 终止符 32 而非 31**）⇒ **不能用 `n` 反推路径长度**
- **junction → `C:\` → `length=1`** ⇒ 句柄判据能识别 junction 指向根

### 1.3 ★ temp 在工作区内的检查（照 DSH）

```rust
pub fn assert_temp_outside_workspace(workspace: &Path, temp: &Path) -> Result<(), String>
```

**〔为什么必须按组件比较而不是字符串前缀〕**
```text
C:\ws2  不是  C:\ws 的子路径
若用 tp_s.starts_with(ws_s) → "c:\ws2\tmp".starts_with("c:\ws") == true → **误判**
```
**→ 按组件逐段比较 + `eq_ignore_ascii_case`（Windows 大小写不敏感）。**

---

## 二、测试（18 个）

### 2.1 词法判据（8 个）

| 测试 | 覆盖 |
|---|---|
| `root_drive_backslash_is_root` | `C:\` |
| `root_drive_forward_slash_is_root` | `C:/` |
| `root_bare_drive_is_root` | `C:`（盘符相对） |
| `root_verbatim_drive_is_root` | `\\?\C:\` |
| `root_single_backslash_is_root` | `\` |
| `normal_directory_is_not_root` | `C:\data\proj` |
| `first_level_directory_is_not_root` | `C:\Windows` |
| `relative_path_is_not_root` | `data\proj` |

### 2.2 装配期早拒（2 个）

`ensure_not_root_path_rejects_drive_root` / `ensure_not_root_path_accepts_normal`

### 2.3 temp 检查（5 个）

| 测试 | 覆盖 |
|---|---|
| `temp_inside_workspace_is_rejected` | `C:\ws\tmp` 在 `C:\ws` 内 |
| `temp_equal_to_workspace_is_rejected` | 相等 |
| `temp_outside_workspace_is_accepted` | `C:\tmp` |
| **`temp_sibling_prefix_is_not_inside`** | **`C:\ws2` 不在 `C:\ws` 内（按组件而非字符串）** |
| **`temp_case_insensitive_prefix_is_inside`** | **大小写不敏感** |

### 2.4 句柄判据（3 个）

`handle_check_rejects_real_root` / **`handle_check_rejects_junction_to_root`** / `handle_check_accepts_normal_directory`

---

## 三、破坏验证（`.loop/fusion/break-test-a12.cjs`，加固版）

**5 个场景全部**断言失败**（不是编译错误）+ 无害改动通过 + 文件完整性通过**

| # | 破坏 | 抓到者 |
|---|---|---|
| ① | 词法判据不拒根 | `root_single_backslash_is_root` |
| ② | 对 Normal 组件不返回 false（误拒一切） | 4 个测试 |
| ③ | 句柄判据 `length==1` → `==999` | **`handle_check_rejects_real_root` + `handle_check_rejects_junction_to_root`** |
| ④ | temp 用字符串前缀 | `temp_sibling_prefix_is_not_inside` |
| ⑤ | `eq_ignore_ascii_case` → `eq` | `temp_case_insensitive_prefix_is_inside` |
| ⑥ | 只改注释 | ✅ 不误报 |

### 3.1 ★★★ 破坏验证暴露的两个真实测试缺陷

#### 缺陷 1：`handle_check_rejects_real_root` 静默跳过

**第一版：**
```rust
let file = match std::fs::File::open(root) {
    Ok(f) => f,
    Err(_) => { eprintln!("跳过：打不开 C:\\"); return; }   // ★ 静默跳过
};
```

**〔问题〕**
`File::open` 打开**目录**会失败（缺 `FILE_FLAG_BACKUP_SEMANTICS`）→
测试**静默跳过** → 破坏验证（去掉 `length==1`）时测试仍"通过"。

**→ 跳过路径让测试形同虚设。**

**修复：**
```rust
let file = OpenOptions::new()
    .read(true)                                    // ★ 必须有读权限标志
    .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)      // ★ 目录必须带这个
    .open(root)
    .expect("必须能打开 —— 打不开说明测试环境异常，应失败而非跳过");
```

**〔两个必要条件〕** `.read(true)` **和** `FILE_FLAG_BACKUP_SEMANTICS` 缺一不可。
我先只加了后者，仍失败；两个都加才成功。

#### 缺陷 2：**junction→根** 没有测试

**〔为什么重要〕**
junction 指向 `C:\` 时，**路径看起来是 `C:\tmp\xxx\link`（不是根）**，
但**真实对象是根** —— 只有句柄判据能发现。

**→ 补了 `handle_check_rejects_junction_to_root`（真实创建 junction）。**

---

## 四、构建产物检查

```text
[1] build --release    exit 0
[2] jlc-sandbox.exe (226 KB) + probe_abs_check.exe (114 KB)
[3] --recon: exit=0, 612 字节
[4] lib 单测 37 passed（A10 的 10 + A11 的 9 + A12 的 18）
    集成测试 6 passed
```

---

## 五、本会话方法误报累计 18 次

| # | 误报 | 根因 |
|---|---|---|
| 14 | 破坏验证只跑集成测试 | ADS 单测在 lib 里 |
| 15 | `is_absolute()` 冗余 | `C:data` 是反例 |
| 16 | A11「恢复后失败」 | 编译错误被当成测试失败 |
| **17** | **A12「恢复异常」** | **字符数 vs 字节数**（`orig.length`=12165 vs `statSync().size`=15221，差 1531 个中文字符 × 2） |
| **18** | **`[exit code: 1]`** | **PowerShell 管道的退出码，不是脚本的**（实际 exit=0） |

**〔第 17 次的教训〕**
中文文件里 `String.length`（UTF-16 单元数）≠ 字节数。
**→ 比较文件大小必须统一用 `Buffer.byteLength` / `statSync().size`。**

**〔第 18 次的教训〕**
`command | Select-Object` 的 `$LASTEXITCODE` 可能反映管道而非命令。
**→ 验证退出码要单独跑，不经管道。**

---

## 六、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| 网络驱动器根（`\\server\share\`） | 本机无网络盘 |
| 符号链接（非 junction）指向根 | junction 已测，symlink 未测 |
| `create_directory_guard` 防止「空目录转 junction」 | 未构造该场景 |
