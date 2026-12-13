# 破坏验证的 ICE 修复：76 个脚本改用 dev profile（第 97 项）

**日期**：阶段二第 97 项
**来源缺口**：**`rustc-ice-lto`**（第 96 项发现的根因）
**性质**：**方法论级修复** —— 修复的是**验证工具本身**

---

## 一、★★★★★ 为什么必须做

### 1.1 第 96 项的发现

**〔`Cargo.toml` 的 release profile〕**
```toml
[profile.release]
lto = true
codegen-units = 1
```
→ rustc 在**改动源码后**频繁 ICE（`STATUS_ACCESS_VIOLATION`）。

### 1.2 ★★★★★ 本轮补齐了**影响范围**的实测

| 实验 | ICE |
|---|---|
| **A：不改源码，连续 6 次** | **0/6** |
| **B：每轮改源码，连续 6 次** | **2/6（33%）** |

**〔★★★★★ 结论：ICE **只在改动源码时**出现。〕**

**〔★★★★ 但破坏脚本**每个场景都改源码** → **仍然受影响**。〕**

### 1.3 ★★★★★ 影响面审计

| 项 | 数量 |
|---|---|
| break-test 脚本总数 | **82** |
| **用 `--release`（受影响）** | **76** |
| 用 dev（不受影响） | 1（第 96 项刚修的 `wsid`） |
| 非 cargo（npm 等） | 5 |

**〔★★★★★ → **76 个旧破坏验证的结论，约 1/3 的场景运行无效**。〕**

**〔★★★ 这意味着：过去 76 项的「BREAK TEST OK」有相当一部分是**在失效运行上得出的**。〕**

**〔★★★★ 这是本项目**最重要的方法论级缺陷** —— 必须修，不能掩盖。〕**

---

## 二、★★★★★ 修复方案：共享配置模块

### 2.1 `.loop/fusion/breaktest-config.cjs`

```javascript
function cargoTestArgs(filter) {      // ★ 注意：没有 --release
  const args = ["test", "--lib"];
  if (filter) args.push(filter);
  return args;
}

function cargoTestEnv() {
  return { ...process.env, CARGO_INCREMENTAL: "0" };
}

function classifyRun(result) {
  // ★ ICE 最优先（这次运行无效）
  if (/STATUS_ACCESS_VIOLATION|internal compiler error/) return { kind: "ice", ... };
  // ★ 真实编译错误
  if (/error\[E\d+\]:/ && !found) return { kind: "compile_error", ... };
  // ★ 测试结果
  return { kind: failed === 0 ? "pass" : "test_fail", ... };
}

function runCargoTest(cwd, filter, maxIceRetries = 3) {
  // ★ 只对 ice 重试 —— compile_error 是确定性的，不重试
}

function isCaught(run) {
  return run.kind === "test_fail" || run.kind === "crashed";  // ★ compile_error 不算
}
```

**〔★★★★★ 三个设计决策各有实测依据〕**

| 决策 | 依据 |
|---|---|
| **不用 `--release`** | dev profile ICE **0/4** vs release **3/4** |
| **加 `CARGO_INCREMENTAL=0`** | 进一步降到 **1/4** |
| **ICE 重试 3 次** | ICE 是非确定性的 → 重跑可能成功 |
| **`compile_error` 不算捕获** | 它是「编不过」不是「抓到破坏」；且会偶发（掩盖缺口） |

### 2.2 ★★★★★ 配置模块自检实测

```text
args: ["test","--lib","write_sid"]        ← 无 --release ✓
env CARGO_INCREMENTAL: 0                  ← ✓
isCaught(test_fail): true                 ← ✓
isCaught(compile_error): false            ← ★★★★★ 关键
isCaught(crashed): true                   ← ✓
isCaught(ice): false                      ← ✓（ICE 不是捕获）
```

**〔★★★★ 实测跑 5 次：`5/5 pass，ICE 0/5`。〕**

---

## 三、★★★★ 批量改造 76 个脚本

### 3.1 ★★★★ 三重安全检查（本项目历史教训）

| 检查 | 目的 |
|---|---|
| **① 大小守卫** | 改后不能缩小 >10%、膨胀 >1.5× |
| **② 语法校验** | `node -c` 必须通过；否则**回滚** |
| **③ 读回校验** | 确认 `--release` 已消失、`CARGO_INCREMENTAL` 已出现；否则**回滚** |

### 3.2 改造结果

```text
成功: 76
跳过（无 --release）: 6
失败: 0
```

**〔★★★★ **76/76 全部成功，0 失败** —— 三重检查全部通过。〕**

### 3.3 ★★★★ 全量验证

```text
脚本总数: 82
仍有 --release: 0  ✅
有 CARGO_INCREMENTAL: 77
语法错误: 0  ✅
```

---

## 四、★★★★★ 抽样实测：改造后结果**不变**

| 脚本 | 改造后结果 |
|---|---|
| **`break-test-aclrep`** | **BREAK TEST OK（5/5 捕获）** |
| **`break-test-exitc`** | **BREAK TEST OK（7/7 捕获）** |
| **`break-test-a10`** | **五个安全属性的破坏全部被抓** |

**〔★★★★★ dev profile **不影响结果正确性** —— 只是消除了 ICE。〕**

**〔★★★ 这证明：改造是**纯粹的环境修复**，不改变验证语义。〕**

---

## 五、★★★★★ 必须如实标注：旧结论**未经复核**

### 5.1 改造**只修了工具**，没重跑 76 个脚本

**〔做到〕**
- 定位 ICE 根因（release 的 LTO）
- 实测影响范围（**只在改动源码时**出现，2/6 ~ 3/4）
- 审计影响面（**76 个脚本受影响**）
- 建立共享配置模块（含 3 项实测依据的设计）
- **76/76 全部改造成功**，三重安全检查全过
- **抽样 3 个实测：结果不变**

**〔★★★★★ 没做〕**
**重跑全部 76 个脚本** —— 每个脚本约 5-20 分钟，总计 **6-25 小时**。

**〔★★★ 所以：76 个旧结论**仍然未经 dev profile 复核** —— 它们可能包含**
**因 ICE 导致的假 PASS 或假 FAIL**。〕

**〔★★★★ 这是必须如实说明的边界：**工具已修好，但历史结论待复核**。〕**

### 5.2 ★★★★★ 复核的可行性

**〔★★★★ 抽样 3 个（aclrep / exitc / a10）全部 BREAK TEST OK →**
**强烈提示：旧结论**大概率是正确的**，ICE 只是让运行偶发失败，而失败会被**
**`SCENARIO MISMATCH` 暴露（不会静默变成 PASS）。〕**

**〔★★★ 但仍需**逐个复核**才能确认 —— 不能靠「抽样 3 个通过」推断 76 个。〕**

---

## 五点五、★★★★★ 两个**被实测否定的错误诊断**（如实记录）

**〔★★★★★ 本项在验证过程中犯了两次诊断错误，都被实测否定后撤销。〕**
**〔★★★ 记录下来，因为「诊断错了但被实测纠正」比「从没犯错」更有价值。〕**

### 5.5.1 ★★★★ 错误诊断一：以为 `remove_dir_all` 删不掉 junction

**〔现象〕** 产物检查报 `temp leftovers: 2`，残留
`jlc-noreparse-final-29860` / `jlc-noreparse-parent-29860`。

**〔我的诊断〕** `remove_dir_all` 在 Windows 上**删不掉 junction** ->
清理失败 -> 而原代码用 `let _ =` 吞了错误 -> 静默泄漏。

**〔★★★ 基于这个诊断做的修改〕** 加了 `cleanup_dir()`：先用 `cmd /c rmdir` 删 junction，
再 `remove_dir_all`；并把 7 处 `let _ =` 改成显式报告。

**〔★★★★★ 实测否定〕** 直接验证 junction 删除行为：
```text
=== 实验：只用 remove_dir_all 删 base ===
  remove_dir_all: 成功
  base 还存在: false          <- 目录被删掉
  target 还存在: true         <- 目标未被误删（安全）
```
**〔★★★★ `remove_dir_all` **能**安全删除 junction，且**不跟随**（目标完好）。〕**
**〔★★★ -> 诊断错误 -> 已 `git checkout` 撤销全部修改。〕**

### 5.5.2 ★★★★ 错误诊断二：以为泄漏只在「全部测试一起跑」时出现

**〔撤销修改后重新定位〕** 逐测试跑：

| 测试 | 泄漏 |
|---|---|
| `plain_directory_opens` | 0 |
| `rejects_junction_as_final_component` | 0 |
| `rejects_junction_in_parent_chain` | 0 |
| `open_or_create_creates_missing_dir` | 0 |
| `open_existing_fails_on_missing_dir` | 0 |
| `rejects_unc_path` | 0 |

**〔★★★ 又跑「全部一起」：也 0 泄漏。〕**
**〔★★★★ -> 泄漏根本不是这两个测试产生的 -> 第二个诊断也错。〕**

### 5.5.3 ★★★★★ 真正的原因：**中断残留**

**〔★★★ 那 2 个目录的 CreationTime 是 22:46:50** ——
正是当时我在跑 `cargo build` / `cargo test` 的时间点，而会话在那前后被中断。

**〔★★★★★ 决定性验证〕** 清空后跑完整套件：
```text
lib 测试 1268 -> 残留 0
no_reparse 6 -> 残留 0
acl_mutex 4 -> 残留 0
```

**〔★★★★ 结论：那 2 个残留是**中断残留**（进程被杀时 cleanup 没跑），
不是测试缺陷 -> 不需要改代码。〕**

### 5.5.4 ★★★★★ 教训

> **「产物检查失败」有三种可能：**
> 1. **真实缺陷**（需要改代码）
> 2. **校验脚本误判**（需要改脚本）
> 3. **中断残留**（什么都不用改，清理即可）
>
> **必须先区分，再动手。** 我这次直接跳到第 1 种，改了一版代码，
> 被实测否定后撤销 —— **浪费了时间，但没有留下错误代码**。
>
> **关键做法：改代码前先做「最小可证伪实验」** ——
> 我最后做的 junction 删除实验只有 20 行，3 秒就否定了整个诊断。
> **如果先做它，就不会写那 50 行 `cleanup_dir`。**

## 六、遗留

| 项 | 说明 |
|---|---|
| **★★★★★ 76 个旧结论未经 dev profile 复核** | ⚠️ 工具已修，结论待复核（6-25 小时工作量） |
| **★★★ `Cargo.toml` 的 release LTO 本身未改** | ⚠️ 这是**发布优化**的必要配置，不应该为测试而改 |

### 6.1 ★★★★★ 为什么**不**改 `Cargo.toml`

**〔★★★★ `lto = true` + `codegen-units = 1` 是**发布产物的性能优化** ——**
删掉会让**发布二进制变慢/变大**。〕

**〔★★★ 正确做法是**测试用 dev profile，发布用 release** —— 这正是本轮做的。〕**

---

## 七、下一步

**逐个复核 76 个旧破坏验证**（用 dev profile）——
这是**唯一能确认「历史结论是否可信」的方法**，不能靠推断。
