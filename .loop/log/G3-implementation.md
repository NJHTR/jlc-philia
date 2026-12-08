# G3 实现日志：状态文件的四重保护

**日期**：阶段二第 47 项
**来源缺口**：**G3**（A7 状态文件未加保护 ACL / 未用 no-reparse / 未接路径互斥）
**源码依据**：`codex-rs/windows-sandbox-rs/src/deny_read_state.rs`（179 行）
- `:127`（**`store_state`**）
- `:130-132`（注释："Never follow the state leaf or truncate it before checking the actual object"）
- `:134-152`（**共享冲突重试**：25ms × 2s deadline）
- `:138`（**`truncate(false)`**）
- `:139`（`share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)`）
- `:140`（**`FILE_FLAG_OPEN_REPARSE_POINT`**）
- `:153`（**`validate_state_file(&file)`**）
- `:155`（**`file.set_len(...)`**）
- `:161`（**`validate_state_file`**）
- `:169`（**`FILE_ATTRIBUTE_REPARSE_POINT == 0`**）
- `:172`（**`nNumberOfLinks == 1`**）

---

## 一、★★★ 修的是什么

### 1.1 原实现（我方）

```rust
std::fs::write(&tmp, &bytes)?;   // ← 三处缺陷全在这行
std::fs::rename(&tmp, path)?;
```

| # | 缺陷 | 后果 |
|---|---|---|
| **一** | **跟随 reparse point** | 攻击者把状态文件换成 symlink → 我方**覆盖任意文件** |
| **二** | **不查硬链接** | 硬链接不是 reparse → 仍会改写目标 |
| **三** | **无并发保护** | 两个进程同时写 → 一个的 rename 覆盖另一个 |

### 1.2 ★★★ G3 的第三个子项需要**澄清**

**G3 原文含「未接路径互斥」。**

**〔但 codex 的 `store_state` 并不使用路径互斥〕**
它用的是**共享冲突重试**（`:144-149`）—— 不是互斥锁。

**〔我方处置〕**
- ✅ 实现共享冲突重试（照 codex）
- ⚠️ **不使用 A9 的 `acl_mutex`** —— 因为 codex 不用，且互斥锁会引入死锁风险
- **→ 如实标注：这一项按 codex 的方式实现（重试），不是互斥锁**

---

## 二、★★★★★ 四重保护

### 2.1 保护 ①：`FILE_FLAG_OPEN_REPARSE_POINT`

```rust
.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)   // 0x0020_0000
```

**〔不加会怎样〕** 打开的是**链接的目标** → 我方会覆盖任意文件。

**〔加上后〕** 打开的是**链接本身** → 后续 `validate_state_file` 能发现它是 reparse 并拒绝。

### 2.2 保护 ②：`validate_state_file`

```rust
fn validate_state_file(file: &File) -> Result<(), String> {
    // ① is_symlink() → 拒绝
    // ② hard_link_count(file)? != 1 → 拒绝
    // ③ FILE_ATTRIBUTE_REPARSE_POINT (0x400) → 拒绝
}
```

**〔★★★ 为什么三条都要〕**

| 检查 | 覆盖 | 为什么其他两条不够 |
|---|---|---|
| `is_symlink()` | symlink | **junction 不是 symlink**（std 返回 false） |
| `hard_link_count` | 硬链接 | 硬链接**不是** reparse → 属性位查不到 |
| `FILE_ATTRIBUTE_REPARSE_POINT` | junction / mount point | `is_symlink()` 漏 junction |

**→ 三者互补，缺一不可。**

### 2.3 保护 ③：`truncate(false)` + `set_len`

```rust
.truncate(false)                    // 不先截断
file.write_all(&bytes)?;
file.set_len(bytes.len() as u64)?;  // 写成功后再收缩
```

**〔为什么〕** 先截断 → 若随后写入失败 → **文件变成空**（数据全丢）。

### 2.4 保护 ④：共享冲突重试

```rust
let deadline = Instant::now() + Duration::from_secs(2);
loop {
    match open(...) {
        Ok(f) => return Ok(f),
        Err(e) if e.raw_os_error() == Some(32 /* ERROR_SHARING_VIOLATION */)
              && Instant::now() < deadline => sleep(25ms),
        Err(e) => return Err(...),
    }
}
```

**〔为什么需要〕** 另一个进程正在写同一文件 → 打开失败 → 等待 25ms 重试（最多 2 秒）。

---

## 三、★★★ 与 codex 的两处差异（我方额外做的）

### 3.1 差异 A：保留「写临时文件 + 原子重命名」

**codex 直接写目标文件**（`truncate(false)` + `set_len`）——
若写到一半崩溃 → **留下半个 JSON** → 下次判畸形 → 重建 → **丢失所有历史**。

**我方用「临时文件 + rename」** → 崩溃时要么旧文件要么新文件。

**〔★★ 但因此需要一个额外 flag〕**
`FILE_SHARE_DELETE`（share_mode 的第三个位）——
`rename` 需要删除权限，若 share_mode 不含 DELETE → **rename 报 os error 5**（实测）。

### 3.2 差异 B：给状态文件加保护 ACL

**codex **没有**这一步（原文无任何 ACL 调用）。**

**〔为什么我方要加〕**
状态文件记录「哪些路径被我方 deny 了」→
若普通用户可改 → 删掉条目 → 下次同步**不再撤销那些 ACE** →
**用户目录永久带 DENY**（正是 G1-partial 的故障形态）。

**〔用法〕**
```rust
let sddl = crate::setup_marker::protected_sddl(sid);  // D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GA;;;用户)
crate::acl_win::apply_protected_sddl(&tmp, &sddl)?;
```
**→ 在 rename **之前**加（消除「已就位但未保护」的窗口）。**

---

## 四、★★★★★ 一个重要的实测发现（假 SID 导致 rename 失败）

### 4.1 现象

**两个已有测试突然失败：**
```text
原子重命名 ... 失败: 拒绝访问。 (os error 5)
```

### 4.2 排查过程

**〔探针 1〕** 完整流程（写 tmp → 加 ACL → rename）**三轮全成功**。
**〔探针 2〕** 各种 share_mode / reparse flag 组合**全成功**。
**〔探针 3〕** 对比假 SID vs 真 SID：

```text
fake1 (S-1-5-21-99): rename: false → 拒绝访问
fake2 (S-1-5-21-1):  rename: false → 拒绝访问
real:                rename: true
```

### 4.3 ★★★★★ 结论

**假 SID 生成的 DACL 只含 SYSTEM / BA / 不存在的用户 →
当前用户失去权限 → rename 失败。**

**〔这是测试数据问题，不是实现缺陷〕**

**〔修法〕**
那两个测试的目的是验证「状态持久化 / 同步顺序」，**不是验证 ACL** →
**传 `None`**（不加 ACL），ACL 保护单独测（用真实 SID）。

**〔★ 教训〕**
测试里**不能用假 SID 去测会改 ACL 的路径** —— 会锁死当前用户。

---

## 五、★★★ 补上的一个真实缺陷（junction 父目录）

### 5.1 发现

**用 `mklink /J` 造 junction 目录作父目录 → 旧的校验**放行** → 写进了 junction 指向的真实目录。**

### 5.2 根因

**`validate_local_directory_path` 只做**词法**校验**（绝对路径 / 盘符 / 无 ADS / 无相对组件）
—— **完全不看文件系统**。

### 5.3 修正

**新增两个函数（`no_reparse.rs`）：**

```rust
pub fn reject_reparse_directory(dir: &Path) -> Result<(), String>   // 查属性位 0x400
pub fn validate_state_directory(dir: &Path) -> Result<(), String>   // 词法 + reparse
```

**〔★ 为什么查属性位而不是 `is_symlink()`〕**
- symlink → `is_symlink()` = true ✅
- **junction → `is_symlink()` = false** ❌
- mount point → 同上 ❌

**→ 必须直接查 `FILE_ATTRIBUTE_REPARSE_POINT`（0x400）。**

---

## 六、测试（829 个，新增 13 个）

| 组 | 数量 | 覆盖 |
|---|---|---|
| **基础** | 1 | 不留 tmp |
| **★★★★★ 保护 ACL** | 2 | **真实 SID → 无 (I)、无 Everyone、有 SYSTEM/BA** / **重复写 3 次** |
| **★★★ 硬链接** | 1 | `hard_link` → `validate_state_file` 拒绝 |
| **对照** | 1 | 普通文件通过 |
| **★★★★ junction** | 2 | 父目录 junction 拒绝 / **叶子 junction 拒绝 + 受害目录未被写入** |
| **★★★★★ 属性位直击** | 3 | `reject_reparse_directory` 拒绝 junction / 不存在路径通过 / **junction 属性含 0x400、真实目录不含** |
| **★★ reparse flag** | 1 | junction 作文件打开会失败 |

**〔★ 真正可执行的部分〕**
全部（junction 不需管理员权限；自建目录加 ACL 不需提权）。

**〔★ 无法验证的部分〕**
- **文件 symlink**：本环境 `mklink` exit 1（无「创建符号链接」权限）
- **`FILE_FLAG_OPEN_REPARSE_POINT` 的直接效果**：需要文件 symlink 才能区分

---

## 七、破坏验证（`break-test-g3.cjs`）

| # | 破坏 | 结果 |
|---|---|---|
| **①** | 去掉 `FILE_FLAG_OPEN_REPARSE_POINT` | ✅ **符合预期不可观测** |
| **②** | `validate_state_file` 不查属性位 | ✅ **符合预期不可观测**（同源逻辑被⑧覆盖） |
| **③** | **不查硬链接** | ✅ 被抓 |
| **④** | **父目录不查 reparse** | ✅ 被抓 |
| **⑤** | **不加保护 ACL** | ✅ 被抓 |
| **⑥** | `truncate(true)` | ✅ **符合预期不可观测**（行为等价） |
| **⑦** | **直接写目标（非原子）** | ✅ 4 个测试 |
| **⑧** | **属性位常量 0x400 → 0x800** | ✅ 被抓 |
| ⑨ | 只改注释 | ✅ 不误报 |

**〔★ ①②⑥ 的不可观测原因已在脚本注释里逐条写明〕**

### 7.1 ★★★ 本轮的三次脚本事故（都是同一类）

**〔事故 1〕** `lines.splice(s, 0, ...newLines)` ——
`newLines` 是 `.join('\n')` 生成的**单行字符串** →
`...string` 把字符串拆成**单个字符**插入 → 文件被毁。

**〔事故 2〕** 模板字符串里含反引号 → `SyntaxError`（本项目第 N 次）。

**〔事故 3〕** 替换时漏掉场景④（占位 splice 把相邻内容一起删了）。

**〔★★★ 最终修法〕**
**删除整个文件，用生成器脚本重新构造** ——
所有锚点用 `JSON.stringify()` 编码，所有内容用 `L.push()` 逐行构造。
**并在生成后立刻校验 9 个锚点都在源码里匹配（全部 ✅）。**

**〔教训〕**
破坏脚本被改坏 3 次后，**重写比修补更快、更可靠**。
**且生成后必须校验锚点匹配**（这次做了，一次通过）。

---

## 八、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| **★★★ `FILE_FLAG_OPEN_REPARSE_POINT` 的直接效果** | ⚠️ **未验证**（本环境建不了文件 symlink） |
| **★★★ `validate_state_file` 的属性位分支** | ⚠️ 同上（`&File` 无法伪造元数据） |
| **★★ 状态文件的保护 ACL 是否真能阻止普通用户改** | ⚠️ 只验证了 ACL 形状；**未用另一个用户身份试改** |
| **★ `truncate(false)` 的实际保护效果** | ⚠️ 需构造「写一半失败」场景，未做 |
| **★ 保护 ACL 与 `rename` 的交互** | ⚠️ 已测「带 ACL 时 rename 成功」，但**跨卷 rename** 未测 |
| **★ G3 的「路径互斥」子项** | ⚠️ **按 codex 的做法实现为重试**，未使用 A9 的 `acl_mutex` |

### 8.1 ★★ 一个如实说明的取舍

**G3 原文写「未接路径互斥」，但 codex 用的是「共享冲突重试」而不是互斥锁。**

**〔我的判断〕**
跟随 codex（重试）更合适：
- 互斥锁需要**全局命名空间**（A9 的 `acl_mutex` 用的是 `Global\` 前缀）→ 需提权
- 重试是**无状态**的 → 不会因进程崩溃留下锁

**〔→ 但这是一个判断，不是证据〕**
**如实标注：若确实需要互斥（如跨进程严格串行），需另行评估。**

---

## 九、下一步

**剩余缺口（7 个）：**
| # | 缺口 | 优先级 |
|---|---|---|
| G5 | H1 提权场景 ACL | 中 |
| G6 | U1 `validate_current()` | 中 |
| G7 | U1 提权检测/安装锁/COM | 中 |
| G4 | S1 helper 签名校验 | 低 |
| G8 | S4 `COMPUTERNAME` 脱敏 | 低 |
| G9 | S4 错误码 24 vs 22 | 低 |
| G10 | H3 `wait_for_complete_frame` | 低 |

**~~G3~~ 本项已修复。**
