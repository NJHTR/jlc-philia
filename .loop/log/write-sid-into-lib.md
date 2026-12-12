# 写 SID 派生 + UTF-16 转换移入库（第 96 项）

**日期**：阶段二第 96 项
**来源缺口**：**`main-testable-logic`**（续）—— `main.rs` 剩余纯逻辑仍测不了
**源码依据**：
- 原实现注释：「照 DSH `workspace-sid.ts`」
- `main.rs` 的 `workspace_write_sid` / `temp_write_sid` / `str_to_wide` / `to_wide` / `default_write_scope`

---

## 一、★★★★★ 盘点：先判定哪些值得移

**〔方法〕** 扫 `main.rs` 的 24 个顶层 fn，按「是否含 Win32 / 文件系统 / 进程 / 时间」分类。

**〔★★★★ 16 个被判「纯」，但多数是误导〕**
- `main` / `run_recon` / `run_repair_grant` 含 `println!` → 不是纯逻辑
- `quote` / `build_batch_command_line` → 第 88 项已移入库

**〔★★★★★ 真正值得移的只有 5 个（3 组）〕**

| 函数 | 行数 | 为什么值得测 |
|---|---|---|
| **`workspace_write_sid`** / **`temp_write_sid`** | 各 9 | **SID 派生决定权限隔离是否正确** |
| **`str_to_wide`** / **`to_wide`** | 各 5 | UTF-16 转换 —— **漏 NUL 会读越界** |
| **`default_write_scope`** | 3 | 默认值 |

### 1.1 ★★★★★ 发现的第一个问题：**两个函数完全相同**

```rust
fn workspace_write_sid(workspace: &Path) -> String { /* sha256 -> S-1-4-a-b */ }
fn temp_write_sid(temp_dir: &Path) -> String { /* 完全一样 */ }
```

**〔★★★★ 只有参数名不同 —— 合并成 `write_sid_for_path`。〕**

**〔★★★ 调用方保持两个别名 → 语义仍然清晰〕**

---

## 二、★★★★★ 核心：`write_sid_for_path`

```rust
pub fn write_sid_for_path(path: &Path) -> String {
    let mut h = Sha256::new();
    h.update(path.to_string_lossy().as_bytes());
    let d = h.finalize();
    let a = u32::from_le_bytes([d[0], d[1], d[2], d[3]]) % (2u32.pow(30) - 1) + 1;
    let b = u32::from_le_bytes([d[4], d[5], d[6], d[7]]) % (2u32.pow(30) - 1) + 1;
    format!("S-1-4-{a}-{b}")
}
```

### 2.1 ★★★★★ 必须如实标注的**设计特性**

**〔`S-1-4` = `SECURITY_NON_UNIQUE_AUTHORITY` —— 字面意思是「非唯一」→ **Windows 不保证全局唯一**。〕**

**〔★★★★ 本实现靠 **sha256 前 8 字节** 派生 → 碰撞概率约 `2^-64`（可忽略但**非零**）。〕**

**〔★★★ 若两个不同路径碰撞 → **两个工作区拿到同一个 SID** → 权限互相串通 →**
**A 的写权限会泄漏给 B。〕**

**〔★★★★ 「这不是本实现的 bug，而是 DSH 设计的固有取舍 —— **如实记录，不假装没问题**。〕**

### 2.2 ★★★★ RID 的取值约束

```rust
% (2u32.pow(30) - 1) + 1
```

**〔★★★★ 为什么 `+1`〕** 保证 **RID 永不为 0** ——
Windows 里 RID 0 有「所有者」语义 → 派生出 `S-1-4-0-x` 语义可能不符预期。

**〔★★★ 为什么 `< 2^30`〕** 有些 ACL 实现只接受 32 位有符号 → 超过会溢出。

### 2.3 ★★★★ 为什么用 `to_string_lossy()`

**〔★★★★ 理由〕** 路径可能含非 UTF-8 字节；lossy 保证**同一路径在不同调用点得到同一字符串** → 同一 SID。

**〔★★★ 但注意〕** 若两个**不同**的非法 UTF-8 路径 lossy 后相同 → 会拿到同一 SID。
Windows 上极罕见（路径通常是 UTF-16）→ 如实记录。

---

## 三、★★★★★ `to_wide_str` / `to_wide_path` 的关键差异

| | `to_wide_str` | `to_wide_path` |
|---|---|---|
| 输入 | `&str` | `&Path` |
| 编码 | `encode_utf16()` | **`OsStr::encode_wide()`** |
| 为什么不同 | 字符串可直接 UTF-16 | **路径可能含非 UTF-16 可表示的字符** |

### 3.1 ★★★★★ 为什么路径不能先 `to_string_lossy`

**〔★★★★ `to_string_lossy` 会把非法序列替换成 U+FFFD → **路径被改坏** →**
**Win32 找不到这个路径。〕**

**〔★★★ `encode_wide` 保留**原始宽字符** → 不丢信息。〕**

**〔★★ 对比：`write_sid_for_path` 用 lossy 是可接受的 —— 那里只需要「同一路径得同一字符串」，
不需要构造真实路径。〕**

### 3.2 ★★★★★ NUL 结尾

**〔★★★★ 若忘了 `push(0)`〕** Win32 的 `PCWSTR` 会**一直读到内存里的下一个 0** →
**读越界** → 崩溃或读到垃圾路径。

---

## 四、测试（1,263 个，新增 14 个）

### 4.1 `write_sid_for_path`（7 个）

| 测试 | 覆盖 |
|---|---|
| **★★★★★ `sid_has_expected_shape`** | **`S-1-4-a-b`（5 段）** |
| **★★★★★ `same_path_gives_same_sid`** | **确定性** |
| **★★★★★ `different_paths_give_different_sids`** | **不同路径不碰撞（实测 7 个）** |
| **★★★★ `case_difference_gives_different_sid`** | **不做大小写归一（让调用方错误暴露）** |
| **★★★★★ `rids_are_never_zero`** | **RID >= 1** |
| `rid_is_within_2_pow_30` | RID < 2^30 |
| `sid_uses_authority_constant` | 常量一致 |

### 4.2 `to_wide_str` / `to_wide_path`（5 个）

| 测试 | 覆盖 |
|---|---|
| **★★★★★ `to_wide_str_appends_nul`** | **NUL 结尾** |
| `to_wide_str_empty_is_just_nul` | 空串 → `[0]` |
| **★★★★ `to_wide_str_handles_non_ascii`** | **中文 + 代理对（emoji）** |
| **★★★★★ `to_wide_path_appends_nul`** | **NUL 结尾** |
| `to_wide_str_and_path_agree_for_simple_paths` | 简单路径一致 |

### 4.3 其它（2 个）

| 测试 | 覆盖 |
|---|---|
| **★★★★ `default_write_scope_is_workspace`** | **默认必须是 `workspace`** |

### 4.4 ★★★★★ 我自己写错的断言

**〔我写的〕** `assert_eq!(parts.len(), 4, "必须 4 段")`

**〔★★★★ 实测 FAILED〕** 实际输出 `S-1-4-331485304-699974506` → **5 段**（`S` 也算一段）。

**〔★★★ 修正为 5 段，并显式断言两段 RID。〕**

**〔★★★★ 「测试断言错了，不是实现错了」—— 又一次印证要分辨这两种。〕**

---

## 五、破坏验证（`break-test-wsid.cjs`）

| # | 破坏 | 预期 |
|---|---|---|
| **①** | **权威改成 `S-1-5`**（错误的 SID 类别） | 捕获 |
| **②** | **去掉 `+1`**（RID 可能为 0） | 捕获 |
| **③** | **加时间盐**（破坏确定性） | 捕获 |
| **④** | **`to_wide_str` 不 push NUL** | 捕获 |
| **⑤** | **`to_wide_path` 不 push NUL** | 捕获 |
| **⑥** | **默认改成 `none`** | 捕获 |
| ⑦ | 只改注释 | 不误报 |

**〔★★★★ 另外验证接线〕** `main.rs` 用库 / 无本地 `workspace_write_sid` / 无本地 `to_wide` /
无本地 `default_write_scope`

---

## 五点五、★★★★★ 破坏验证暴露的两个**方法论级**发现（本轮最重要）

### 5.5.1 ★★★★★ rustc ICE：release profile 的 LTO 让编译器频繁崩溃

**〔背景〕** 本轮做破坏验证时，反复出现 `compile_error` / `crashed` ——
**连「只改一行注释」的无害场景也崩**。

**〔★★★★★ 实测一：ICE 频率 3/6 = 50%**】

```text
第 1 轮: exit=0  ICE=false
第 2 轮: exit=101 ICE=false
第 3 轮: exit=101 ICE=true    ← rustc 内部崩溃
第 4 轮: exit=0  ICE=false
第 5 轮: exit=101 ICE=true
第 6 轮: exit=101 ICE=true
```

**〔★★★★★ 实测二：五种缓解方案对比（每组 4 轮，只改注释）】**

| 方案 | ICE | ok |
|---|---|---|
| **baseline（release + LTO）** | **3/4** | 0/4 |
| `CARGO_INCREMENTAL=0` | 1/4 | 2/4 |
| `--test-threads=1` | 2/4 | 1/4 |
| 两者结合 | 1/4 | 3/4 |
| **`dev` profile（无 LTO）** | **0/4** | **4/4** |

**〔★★★★★ 实测三：dev profile 加跑 8 轮 —— 8/8 ok，ICE=0】**

**〔★★★★ 根因〕** `Cargo.toml` 的 `[profile.release]` 有 `lto = true` + `codegen-units = 1` ->
rustc 在**频繁重编**时崩溃（`STATUS_ACCESS_VIOLATION`）。

**〔★★★★★ 结论〕** **破坏验证必须用 dev profile** —— 否则约一半的运行是无效的，
**结论不可信**。已把 `break-test-wsid.cjs` 改用 `cargo test --lib`（dev）+ `CARGO_INCREMENTAL=0`。

**〔★★★ 这与第 84 项遇到的 `STATUS_ACCESS_VIOLATION` 是**同一现象** ——
当时误判为「`from_u128` 少写 16 位」，实际可能是 LTO 引起的偶发崩溃。〕**

### 5.5.2 ★★★★★ `compile_error` **不能算「破坏被抓到」**

**〔问题〕** 破坏场景故意改坏代码 -> 编译失败 -> 判 `compile_error` ->
原来的判据把它算作**捕获成功**。

**〔★★★★ 为什么错〕** 编译失败**不是「测试抓到了破坏」**，而是「代码编不过」。
两者语义不同：前者证明测试有效，后者只证明代码坏了。

**〔★★★ 更危险的是〕** 实测发现 `compile_error` **会偶发**（ICE 引起）->
若把它算作捕获 -> **会掩盖真实的测试缺口**（假 PASS）。

**〔★★★★ 修法〕** 判据改成**只认 `test_fail` / `crashed`**；
且对「非真实编译错误」的 `compile_error` **重试**（最多 2 次）。

### 5.5.3 ★★★★ 一个我自己写错的判据（第二次）

**〔我写的〕** `const noLocalSid = !/^fn workspace_write_sid/m.test(mainSrc);` ——
要求「没有本地的 `workspace_write_sid`」。

**〔★★★★ 为什么错〕** 我在接线时**有意保留**了别名：
```rust
fn workspace_write_sid(p: &Path) -> String { write_sid_for_path(p) }
```
目的是**保持调用点不变** -> 所以「没有本地函数」这个判据是错的。

**〔★★★ 正确判据〕** 别名**存在**且**只是委托**（函数体只有一行委托）+
本地**没有** `Sha256::new()`（真正的实现已移走）。

## 六、遗留

| 项 | 说明 |
|---|---|
| **★★★★ `S-1-4` 的碰撞风险** | ⚠️ DSH 设计的固有取舍（`2^-64`）→ **已如实标注** |
| **★★★ `to_string_lossy` 的路径归一风险** | ⚠️ 非 UTF-8 路径可能 lossy 后相同 |

### 6.1 ★★★★★ 如实标注

**〔做到〕**
- `write_sid_for_path`（合并了两个完全相同的函数）
- `to_wide_str` / `to_wide_path`（**区分了 lossy 与无损**）
- `default_write_scope`
- **14 个测试**
- `main.rs` 缩减 **344 字节**（78,462 → 78,118）

**〔★★★★ 没做〕**
**`S-1-4` 碰撞的数学保证** —— 无法做到（那是 DSH 的设计约束）→ **如实标注为设计特性**，
不假装「保证唯一」。
