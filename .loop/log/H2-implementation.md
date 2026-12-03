# H2 实现日志：command-runner 独立进程

**日期**：阶段二第 28 项（第 3 层第 3 项）
**设计文档**：`.loop/fusion/design/H2.md`（**注意：该文档的内容是 singleflight，与 gaps-v2 的 H2 定义不符 —— 已在上一轮修正其附注**）
**源码依据**：`codex-rs/windows-sandbox-rs/src/helper_materialization.rs`（387 行）
- `:19`（`DEV_BUILD_VERSION_SENTINEL = "0.0.0"`）
- `:20`（`COMMAND_RUNNER_EXE`）
- `:21`（`BIN_DIRNAME = "bin"`）
- `:22`（`RESOURCES_DIRNAME`）
- `:44`（`resolve_command_runner`）
- `:52`（★ 注释："Missing packaged helpers must fail rather than search PATH or create a copy."）
- `:64`（`copy_runner_if_needed`）
- `:122`（`copy_runner_if_needed` 实现）
- `:151`（`sibling_source_path`）
- `:161`（`bundled_executable_path_for_exe` —— **三级查找**）
- `:192`（★ junction 重试注释）
- `:194`（`materialized_file_name`）
- `:198`（`helper_version_suffix`）
- `:204`（`dev_build_suffix`）

---

## 一、★★★ command-runner 为什么必须独立进程

| 理由 | 说明 |
|---|---|
| **降权令牌** | 主进程用高权限令牌；命令要在**降权令牌**下跑 → 必须 `CreateProcessAsUserW` 起新进程 |
| **崩溃隔离** | 命令崩溃/被杀**不影响主进程** |
| **Job Object 管控** | runner 可被 Job 完整管控（进程树 + 资源上限） |

**→ 于是需要「找到 runner 并准备它」的逻辑 = H2。**

---

## 二、★★★★★ 三级查找（照 codex 逐行）

```rust
① dir/file_name                       —— 同级（最常见）
② 若 dir 是 "bin/" → package_dir/jlc-resources/file_name
③ dir/jlc-resources/file_name
```

### 2.1 ★★★ 顺序为什么不能错

**有测试 `sibling_wins_over_resources`：**
若顺序反了（resources 优先）→ **会用 resources 里的旧版本覆盖同级的新版本**。

**破坏场景② → 该测试失败 ✅**

### 2.2 ★★★★★ 绝不查 PATH（最关键的安全属性）

**有测试 `does_not_search_path`。**

**〔为什么〕**
若查 PATH → 攻击者可在 PATH 前置目录放同名文件 → **提权执行恶意代码**。

**〔codex 注释（`:54`）〕**
> "Missing packaged helpers must fail rather than search PATH or create a copy."

**破坏场景①（加 PATH 回退）→ 2 个测试失败 ✅**

### 2.3 ★★★ junction 重试（codex `:192`）

**codex 注释：**
> "Installer bin directories can be junctions, so retry beside the real executable once."

**〔问题〕**
安装器的 `bin/` 目录**可能是 junction**（目录符号链接）。
`std::env::current_exe()` 返回**junction 路径**而不是真实路径 →
`exe.parent()` 是 junction 目录 → **在那里找不到文件**。

**〔解法〕**
```rust
find(exe).or_else(|| find(&dunce::canonicalize(exe).ok()?))
```

**〔★ `dunce::canonicalize` 是什么〕**
= `std::fs::canonicalize` + **去掉 `\\?\` 前缀**。
因为 `std::fs::canonicalize` 在 Windows 上返回 `\\?\C:\...`（UNC 形式），很多 API 不接受。

**〔我方实现〕**
`std::fs::canonicalize(exe)` → `dunce_simplify_pub`（去掉前缀）→ 再找。

**〔★ 为此把 A6 的 `dunce_simplify` 公开为 `dunce_simplify_pub`〕**

**〔为什么只在第一次失败后才 canonicalize〕**
canonicalize 是一次文件系统操作（可能慢）。绝大多数情况第一次就成功。

---

## 三、★★★ 版本化文件名

```rust
pub fn materialized_file_name(suffix: &str) -> String {
    format!("jlc-command-runner-{suffix}.exe")
}
```

### 3.1 为什么必须版本化

**若文件名固定** → **升级时新旧版本共存会冲突**：
- 旧 runner 正在运行（被 Job 持有）→ **无法覆盖**
- 覆盖失败 → **新版本用不上**

**→ 版本化 → 新版本用新名字 → 不冲突**，旧的等它退出后可清理。

**有测试 `materialized_name_is_versioned` / `different_versions_give_different_names`。**

### 3.2 ★★ dev build 的特殊处理

```rust
pub fn helper_version_suffix(source: &Path, pkg_version: &str) -> Result<String, String> {
    if pkg_version == DEV_BUILD_VERSION_SENTINEL {   // "0.0.0"
        dev_build_suffix(source)                      // {len}-{mtime:x}
    } else {
        Ok(pkg_version.to_string())
    }
}
```

**〔为什么〕**
dev build 版本号固定 `0.0.0` → 版本化文件名永远相同 →
**改了代码但文件名不变** → 新鲜度检查可能误判（虽然大小+mtime 能兜底，但名字不变会让「旧文件正在运行」问题重现）。

**→ dev build 用 `{len}-{mtime_secs:x}` → 每次构建都不同。**

**有测试 `dev_version_uses_len_and_mtime` / `dev_suffix_changes_when_content_changes`。**

---

## 四、★★ 我方对 codex 的两个改进

### 4.1 ★★ 复制失败**不回退**到源路径

**codex（`:114`）：**
```rust
Err(err) => {
    log_note("helper copy failed ... falling back to legacy path {}", source.display());
    source.to_path_buf()      // ← 回退到源路径
}
```

**〔问题〕**
源路径可能在**攻击者可写的目录**里。
物化的目的就是「把 helper 放到我们自己的目录并设 ACL」；
若复制失败就回退 → **物化白做** → 用了一个不可信的文件。

**我方**：复制失败 → **直接报错**。

**有测试 `legacy_errors_when_runner_not_found`（断言**不建目录**、**报错**）。**

### 4.2 ★★ 清理旧版本（codex **没有**这一步）

**〔问题〕**
版本化文件名解决了「升级冲突」，但**旧文件会残留**：
每次升级留下 old 版本的 runner → **磁盘膨胀 + 攻击面扩大**（旧版本可能有已知漏洞）。

**→ 我方补 `cleanup_old_runners`。**

**〔★ 四条安全规则〕**
1. **只删 `.sandbox-bin/` 里的文件**（不递归）
2. **只删 `jlc-command-runner-*.exe` 形式**
3. **保留当前版本**（`keep` 参数）
4. **删除失败不报错**（可能正在运行 → 下次再删）

**有测试 5 个：删旧版本 / 不删无关文件 / 不递归删目录 / 保留当前版本 / 目录不存在。**

---

## 五、测试（23 个）

| 组 | 数量 | 覆盖 |
|---|---|---|
| 常量 | 2 | 照 codex / `jlc-` 前缀 |
| **版本化文件名** | 3 | 带版本 / 不同版本不同名 / release 用包版本 |
| **dev build 后缀** | 4 | len-mtime / 内容变化后缀变 / 不变时相同 / 源缺失报错 |
| **★★★ 三级查找** | 7 | 同级 / resources / bin 父级 / **同级优先** / 找不到返回 None / **绝不查 PATH** |
| **运行时策略** | 2 | **Registered 必须失败** / Legacy 不回退 |
| **清理** | 5 | 删旧 / **不删无关** / **不递归** / 保留当前 / 目录不存在 |
| 路径 | 1 | 与 H1 同目录 |

---

## 六、破坏验证（`break-test-h2-impl.cjs`）

**7 个被抓到 + 1 个符合预期不可观测 + 无害改动通过 + 文件完整性通过**

| # | 破坏 | 结果 |
|---|---|---|
| **①** | **★★★★★ 查 PATH** | ✅ 2 个测试 |
| **②** | **查找顺序反了** | ✅ `sibling_wins_over_resources` |
| **③** | **Registered 找不到不失败** | ✅ |
| **④** | 文件名不带版本 | ✅ 2 个测试 |
| **⑤** | dev 后缀不用长度 | ✅ 2 个测试 |
| **⑥** | **清理不检查前缀** | ✅ `cleanup_ignores_unrelated_files` |
| ⑦ | 清理不保留当前版本 | ✅ 2 个测试 |
| **⑧** | 清理不检查是否文件 | ✅ **符合预期**（见 §6.1） |
| ⑨ | 只改注释 | ✅ 不误报 |

### 6.1 ★★★ 场景⑧：实测 remove_file 本身有保护

**我原以为**：不检查 `is_file()` → 会删目录 → 测试应能抓到。

**〔实测（专门写探针）〕**
```text
[实测] remove_file(目录) -> Some("拒绝访问。 (os error 5) (kind=PermissionDenied)")
[实测] 目录仍在: true
```

**→ `std::fs::remove_file` 对目录返回 `PermissionDenied(5)`，目录不会被删。**

**→ 不检查 `is_file()` 确实无副作用。抓不到是合理的。**

**〔那这个检查还有什么价值〕**
1. 语义更明确
2. 省一次失败的系统调用
3. 若有 junction/symlink 目录，行为可能不同（**未实测**）

---

## 七、★★★★★ 顺带修复的一个真实卫生问题：测试目录残留

### 7.1 发现

**产物检查里加了「测试临时目录无残留」→ 发现 134 个残留！**

```text
jlc-h1: 63
jlc-s4: 25
jlc-a8: 16
jlc-s1: 13
jlc-i4: 9
jlc-a6: 9
...
```

### 7.2 两个根因

**① 目录名复用**
`tmp_home` 用 `{prefix}-{tag}-{pid}` —— 同一 tag 在同一次运行内唯一，
但**若上次运行残留**（因 panic 未清理）→ 本次会先删再建（看似没问题）。
**真正的风险**：同一进程内两次调用用同一 tag → 互相清理。

**② 部分测试忘了 `remove_dir_all`**
`command_runner` 的 5 个「版本后缀」测试只测纯函数，我写时没意识到 `tmp_home` 建了目录。

### 7.3 修复

**① 加纳秒时间戳**（3 个模块：`command_runner` / `helper_materialization` / `setup_error`）：
```rust
let nanos = SystemTime::now().duration_since(UNIX_EPOCH)?.as_nanos();
format!("jlc-h2-{tag}-{pid}-{nanos}")
```

**② 补 5 个测试的清理**

### 7.4 效果

```text
修复前: 134 个残留
修复后: 0 个残留 ✅
```

**〔★ 这个检查现在固化进产物检查脚本〕**
每次产物检查都验证「测试临时目录无残留」 → 防止再次累积。

---

## 八、构建产物检查

```text
[1] build --release    exit 0
[2] jlc-sandbox.exe (226 KB)
[3] --recon: exit=0, 612 字节
[4] lib 单测 586 passed
    no_reparse 集成 6 passed
    acl_mutex 集成 5 passed
[5] 系统完整性 + ★ H2 特有检查
    TEMP ACL 完整: ✅
    无残留 UAC 进程: ✅
    测试临时目录无残留: ✅
    项目目录无误建 runner: ✅
```

---

## 九、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| **★★★ junction 重试的真实效果** | ⚠️ **未实测** —— 造一个 junction 再测 `current_exe` 行为，成本较高 |
| **`dunce_simplify_pub` 对 `\\?\` 前缀的处理** | ⚠️ 有 A6 的测试覆盖，但**没测 canonicalize 后的实际形态** |
| **真实 runner 的启动** | ⚠️ 未验证（runner 可执行文件不存在 —— 本项只做解析，不做启动） |
| **清理时 runner 正在运行** | ⚠️ 未实测（删除失败不报错，但没验证「确实失败」） |
| **多版本并存时的行为** | ⚠️ 只测了「保留当前、删其它」，没测「旧版本仍在运行」 |

### 9.1 ★★★ 本项的真实边界

**H2 只做「解析与物化路径」—— 不做「启动 runner」。**

**〔启动在 H3（elevated runner IPC）〕**
H3 会涉及：管道建立、协议帧、超时、错误传递。
**→ H2 是 H3 的前置。**

**〔本项能验证什么〕**
- ✅ 三级查找的顺序与安全性（不查 PATH）
- ✅ 版本化文件名的正确性
- ✅ 清理的安全规则
- ✅ 两种运行时的相反策略

**〔本项不能验证什么〕**
- ❌ runner 是否真的能启动
- ❌ junction 重试是否真的有效

### 9.2 ★★ 一个必须注意的对照

**codex 的 `resolve_exe_for_launch` 在复制失败时**回退源路径**（`:114`）。**
**我方不回退。**

**〔这是一个设计取舍〕**
| 选择 | 优点 | 缺点 |
|---|---|---|
| **回退（codex）** | 复制失败也能跑（可用性） | 用了一个可能不可信的文件（安全） |
| **不回退（我方）** | 安全边界严格 | 复制失败就完全不能用 |

**→ 我方选安全。但**这意味着**：若 `.sandbox-bin/` 不可写（如磁盘满、权限不足）→ **整个沙箱不可用**。**

**〔这是必须让用户知道的取舍〕** 已在 §4.1 记录。

---

## 十、下一步

**剩余 4 项：H3 / I6 / U1 / W3。**

**H3（elevated runner IPC）是 H2 的直接下游** —— 需要管道协议、帧格式、超时。
