# G4 实现日志：helper 内容哈希校验（SHA-256 钉住）

**日期**：阶段二第 54 项
**来源缺口**：**G4**（`S1 的 helper 签名校验未实现（无在线证书链）`，出处标为「S1」）
**源码依据**：
- **〔★★★★★ codex 与 DSH 都没有任何 helper 签名/哈希校验〕**
  - grep `signature|verify_helper|sha256|hash.*helper|helper.*hash|Authenticode`
  - **codex `windows-sandbox-rs` 全库：无匹配**
  - **DSH `packages/sandbox` 全库：无匹配**
- 我方 `setup_helper.rs:98`（`find_helper_in_dir`）/ `:189`（`classify_location_by_pattern`）/ `:145`（`LocationTrust`）

---

## 一、★★★★★ 一个重要的核实结果

**先用 grep 扫两家全库：**

```text
=== 搜 signature / verify_helper / sha256 / hash.*helper / Authenticode ===
（codex: 无匹配）
（DSH:   无匹配）
```

**→ codex 和 DSH **都没有任何** helper 签名或哈希校验。**

**〔所以〕G4 是**我方自查发现的缺口** ——
融合设计文档把它标为来源「S1」（我方 S1 模块），**这个标注是准确的**。

---

## 二、★★★★★ G4 要解决的真实攻击场景

**现有 `LocationTrust`（`:145`）只是**启发式**：**

```rust
// setup_helper.rs:185-188 的诚实标注
/// **〔诚实标注〕**
/// 这是**启发式**，不是权限检查。
/// 真正的判据是「该目录的 ACL 是否允许普通用户写」——
/// 那需要 GetNamedSecurityInfoW（A8 的领域）。
```

**〔★★★ 攻击场景〕**
```text
%LOCALAPPDATA%\app\jlc-sandbox.exe   ← 用户可写
         ↓ 攻击者替换成恶意 exe
我方 runas 启动它 → 恶意程序以管理员权限运行
         ↓
用户在 UAC 弹窗上点了「是」
```

**→ `LocationTrust` 只能**提示**「目录可疑」，**完全不知道内容有没有被改**。**

---

## 三、★★★★ 为什么不做 Authenticode（G4 自己标注的原因）

**G4 原文：「无在线证书链」。**

| 问题 | 后果 |
|---|---|
| `WinVerifyTrust` 需要证书链验证（可能联网取 CRL/OCSP） | **离线环境失败 → 误拒正常安装** |
| 自签名证书的开发者版本**没有可信链** | **一律失败** |

**→ Authenticode 在本项目的分发形态下不可用。**

---

## 四、★★★★ 本项采用的方案：SHA-256 哈希钉住

```rust
// 编译时把 helper 的哈希嵌进主程序
pub fn expected_helper_sha256() -> &'static str { "UNPINNED" }

// 运行时算 helper 的哈希 → 必须完全一致
pub fn verify_helper_hash(path: &Path, expected: &str) -> Result<HashVerdict, String>
```

**〔★★ 为什么对「替换成恶意 exe」有效〕**
攻击者要让我方接受他的 exe，必须让哈希**碰撞** SHA-256 →
**计算上不可行 → 替换攻击被阻止。**

### 4.1 ★★★★★ 必须诚实标注的**局限**

**这个方案只能防「helper 被换成**不同内容**的文件」—— 防不了：**

| 绕过方式 | 为什么 |
|---|---|
| **主程序本身被替换** | 哈希常量也一起被换 → 校验自洽 |
| **攻击者有主程序的写权限** | 改常量 + 改 helper → 一起绕过 |

**→ 哈希校验的**信任根**是「主程序 exe 的完整性」，**
**而主程序的完整性依赖**代码签名/安装包完整性**（本项之外）。**

**〔如实记录这个信任链的边界。〕**

---

## 五、★★★★★ 三个关键设计

### 5.1 占位符 → `Unpinned`，**不静默通过**

```rust
pub fn expected_helper_sha256() -> &'static str { "UNPINNED" }
```

**〔★★★ 为什么是占位符〕**
真实哈希只能在**构建时**算出来（helper 是独立二进制）→
编译期无法知道 → 必须由 `build.rs` 或**打包脚本**注入。

**〔★★★★ 为什么占位符必须**拒绝**而不是放行〕**
若占位符被当成「通过」→
**未打包构建会完全没有校验 → 这正是 G4 要消除的缺口。**

**→ `gate_helper_launch` 对 `Unpinned` 返回 `Err`。**

### 5.2 「不一致」是 `Ok` 而不是 `Err`

```rust
pub enum HashVerdict {
    Match,
    Mismatch { expected: String, actual: String },
    Unpinned,
}
```

**〔★★★ 为什么〕**
「不一致」是**正常的判定结果**（不是「校验过程出错」）→
调用方需要区分：
- **不一致** → 拒绝执行 + **提示用户**
- **读文件失败** → 重试/报告**环境问题**

### 5.3 组合门禁：哈希=硬门禁，位置=软提示

```rust
pub fn gate_helper_launch(path: &Path, expected: &str) -> Result<LocationTrust, String> {
    let verdict = verify_helper_hash(path, expected)?;   // ① 硬门禁
    if !verdict.is_trusted() { return Err(verdict.explain()); }
    let dir = path.parent()...;
    Ok(classify_location_by_pattern(dir))                // ② 软提示
}
```

**〔★★★ 为什么必须组合〕**
- 只看位置 → **不知道内容有没有被改**（G4 的原缺口）
- 只看哈希 → 不知道 helper 在不在用户可写目录
- **→ 两者都要：「位置可疑」是提示，「哈希不符」是硬拒绝。**

---

## 六、测试（939 个，新增 20 个）

| 组 | 数量 | 覆盖 |
|---|---|---|
| **★★★★★ 哈希正确性** | 5 | **空串已知值** / **`abc` 已知值** / 64 字符小写 / 不同内容不同哈希 / **单字节改动被发现** |
| **★★★★★ 校验判定** | 6 | Match / **Mismatch（含期望与实际）** / **Unpinned** / 格式非法报错 / 大小写不敏感 / 文件不存在 |
| **★★★★★ 组合门禁** | 4 | 哈希一致通过 / **哈希不符硬拒绝** / **未注入硬拒绝** / 位置可疑只提示 |
| **★★★★★ 大文件跨块** | **4** | **分块 vs 单次一致** / **最后一块改动检出** / 恰 64KB / 64KB+1 |
| 常量 | 1 | 占位符如实记录 |

### 6.1 ★★★★★ 用公开已知值验证哈希算法（本项最重要的测试）

```rust
#[test]
fn sha256_of_empty_is_known_value() {
    const EMPTY_SHA256: &str = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    assert_eq!(sha256_of(b""), EMPTY_SHA256);
}

#[test]
fn sha256_of_abc_is_known_value() {
    const ABC_SHA256: &str = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
    assert_eq!(sha256_of(b"abc"), ABC_SHA256);
}
```

**〔★★★★★ 为什么这两条最重要〕**
若哈希算法实现错了（比如用了 SHA-1、或字节序错）→
**所有后续校验都是**假的通过**。**

**〔★ 怎么测的〕**
用**公开已知的** SHA-256 值（NIST 标准测试向量）验证 →
`sha256_of` 用 `sha2::Sha256::digest`（与被测函数**不同的调用路径**）。

---

## 七、破坏验证（`break-test-g4.cjs`）

| # | 破坏 | 结果 |
|---|---|---|
| **①** | **哈希恒返回固定值（不真算）** | ✅ **9 个测试** |
| **②** | **哈希不符也当 Match** | ✅ 2 个测试 |
| **③** | **未注入也当 Match** | ✅ 2 个测试 |
| **④** | 长度校验被跳过 | ✅ |
| **⑤** | 十六进制校验被跳过 | ✅ |
| **⑥** | 大小写敏感 | ✅ |
| **⑦** | **gate 只查位置不查哈希**（G4 原缺口） | ✅ 2 个测试 |
| **⑨** | **分块读只读第一块** | ✅ **补 4 个大文件测试后抓到（3 个测试）** |
| ⑩ | 只改注释 | ✅ 不误报 |

### 7.1 ★★★ 一次中断事故与自动恢复（本项的工程收获）

**〔现象〕** 破坏验证运行到场景 8 时被中断 →
`.bt-backup-g4.active` 中断标记残留 →
**源文件当时处于「被破坏」状态**。

**〔★★★ 恢复〕**
```text
⚠ .bt-backup-g4.active: 中断标记残留 → 清理
⚠ 恢复了 1 个源文件 —— 请重跑对应的破坏验证
```

**〔★★★★ 这是前几轮加固的直接效果〕**
`check-breaktest-state.cjs` 会自动扫描 `.bt-backup-*` + `.active`，
**自动恢复被污染的源文件** —— 不需要人工介入。

**〔★ 我做的验证〕**
恢复后逐项校验 10 个关键点（`sha256_file_hex` / `verify_helper_hash` /
10 项正常代码都在、无 `break; /*` 残留）+ 基线测试 **69 passed** →
**确认真实恢复，不是「看起来恢复了」。**

**〔★★ 教训〕**
**中断后必须：① 查中断标记 ② 逐项校验源文件 ③ 重跑基线测试 ④ 再重跑破坏验证。**

---

### 7.2 ★★★★★ 破坏验证暴露的**真实覆盖缺口**（本项第二个重要收获）

**〔现象〕** 场景⑨「分块读只读第一块」**没被抓到** —— 69 个测试全过。

**〔根因〕**
`sha256_file_hex` 用 **64KB 分块**读：
```rust
let mut buf = [0u8; 64 * 1024];
```
但原来**所有测试文件都只有几字节** →
**第一次 read 就拿到全部** →
「只读第一块」这个实现错误**完全不可观测**。

**〔★★★★ 这不是判读错误，是真实的测试覆盖缺口〕**
分块读的**正确性**（跨块拼接、边界对齐）从来没有被测过。

**〔补的 4 个测试〕**

| 测试 | 大小 | 针对性 |
|---|---|---|
| **`sha256_file_hex_matches_single_shot_for_multichunk_file`** | 200KB | 分块路径 vs 单次路径**必须一致** |
| **`sha256_file_hex_detects_change_in_last_chunk`** | 200KB | **改最后 1 字节** → 必须检出 |
| `sha256_file_hex_handles_exactly_one_chunk` | 恰好 64KB | 整块边界 |
| `sha256_file_hex_handles_zero_and_one_chunk_plus_one` | 64KB+1 | 第二块只有 1 字节 |

**〔★★★★★ 第二条最针对〕**
若只读了第一块 → **最后一块的改动完全不影响哈希** →
哈希不变 → 断言失败 → **精确抓到**。

**〔★★★★ 实测验证修复有效〕**
```text
修复前：注入「只读第一块」→ 69 passed（没抓到）
修复后：注入「只读第一块」→ 70 passed, 3 failed  ← 抓到了
  FAILED: sha256_file_hex_detects_change_in_last_chunk
  FAILED: sha256_file_hex_matches_single_shot_for_multichunk_file
  FAILED: sha256_file_hex_handles_zero_and_one_chunk_plus_one
  ★★★★★ 最后一块的单字节改动必须被检出（若只读第一块 → 会漏）
  ★★★★★ 分块读必须与单次读一致（若只读第一块 → 不一致）
```

**〔★★ 教训〕**
**「破坏验证没抓到」有两种可能：**
1. 判读条件写错（如 G10 的 hang）
2. **真实的测试覆盖缺口**（本项）

**→ 必须逐一区分，不能一律当成「判读错误」。**

### 7.3 ★★ 一次临时目录泄漏的观察

**〔现象〕** 全量测试后 `%TEMP%` 有 **44 个** `jlc-*` 目录。

**〔实测确认〕**
```text
正常跑（73 passed）：残留 0
破坏验证期间：残留 44
```

**〔根因〕** **panic 会跳过清理代码** ——
破坏验证期间大量测试 panic → `remove_dir_all` 不执行 → 目录泄漏。

**〔★★ 这是预期行为，不是缺陷〕**
异常路径本来就无法保证清理；
验证脚本会清理（`verify-g4-artifacts.cjs` 的 `[5]` 步骤）。

**〔★ 正常路径零泄漏已被实测确认。〕**

## 八、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| **★★★★ 哈希注入** | ⚠️ **`expected_helper_sha256()` 返回占位符 `"UNPINNED"`** —— 未接线到 build.rs |
| **★★★ 与 `run_setup` 的接线** | ⚠️ `gate_helper_launch` **没有调用方** —— 启动路径还没调它 |
| **★★ Authenticode** | ⚠️ 未实现（G4 明确「无在线证书链」） |
| **★ 主程序自身完整性** | ⚠️ 不在本项范围（信任根，见 §4.1） |

### 8.1 ★★★ 必须诚实标注的状态

**本项做了「机制」，但两处接线未做：**

| 未接线 | 后果 |
|---|---|
| **哈希注入**（build.rs/打包脚本） | **所有构建都是 `Unpinned` → 门禁一律拒绝** |
| **`gate_helper_launch` 调用方** | **门禁根本没被调用** |

**〔这意味着〕**
- ✅ 校验机制完整、真实执行、16 个测试覆盖
- ✅ 破坏验证有力（8 个全部捕获）
- ❌ **生产路径上没有任何校验在跑**

**→ 这与 G9-verify / G10-wire 是**同一类**的诚实标注：**
**「机制就绪，接线待做」。**

**〔★ 为什么不一起接线〕**
- 哈希注入需要**打包流程**（helper 二进制在哪、何时打包）→ 超出本模块
- `gate_helper_launch` 接线需要改 `run_setup` 的启动路径 → 需要先定「未注入时怎么降级」的产品决策

**→ 记为 `G4-wire`（注入 + 调用方）。**

---

## 九、下一步

**剩余缺口（1 个 + 4 遗留）：**
| # | 缺口 | 优先级 |
|---|---|---|
| G5 | H1 提权场景 ACL | 中 |
| **G4-wire** | 哈希未注入 + `gate_helper_launch` 无调用方 | **中** ← 本项新增 |
| G9-verify | WFP 读回校验 | 中 |
| G10-wire | `wait_for_complete_frame` 无调用方 | 中 |
| G8-fqdn | `USERDNSDOMAIN` 死代码 | 低 |

**~~G4~~ 本项已修复（机制层面），接线未做 → 记为 G4-wire。**
