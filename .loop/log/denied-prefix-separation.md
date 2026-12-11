# 拒绝前缀独立（第 92 项：恢复 `denied` 分类）

**日期**：阶段二第 92 项
**来源缺口**：**`denied-class-disabled`** —— 第 91 项修误判的必然代价
**源码依据**：`docs/permission-sandbox-design.md:2136-2153`（§9.1 三路信号）

---

## 一、★★★★★ 缺口：拒绝与失败共用前缀

### 1.1 Rust 侧原状

| 位置 | 打印内容 | 退出码 |
|---|---|---|
| `main.rs:153`（沙箱失败） | `jlc-sandbox: {e}` | **125** |
| `main.rs:171`（参数错误） | `jlc-sandbox: --check-full-access 需要一个目录` | **126** |
| `main.rs:220/229/257`（REPAIR_REFUSED） | `jlc-sandbox: REPAIR_REFUSED ...` | **126** |

**〔★★★★★ 问题：**失败与拒绝用同一个前缀**〕**

### 1.2 ★★★★ 后果

**〔★★★ TS 侧顺序：前缀检查 → 125/126 → ...〕**
- 所有 `126` 都被 `jlc-sandbox:` 前缀命中 → 判成 **`sandbox-failed`**
- **`denied` 永远不会被产出**

**〔★★★★ 而第 91 项把「无前缀的 126」保守归为 `command-failed` →〕**
**拒绝路径既有前缀（→ failed）、又不可能无前缀（→ ambiguous）→ `denied` 彻底失效。**

---

## 二、★★★★★ 修法：**两个专属前缀**

### 2.1 新增常量

```rust
pub const SANDBOX_FAILED_PREFIX: &str = "jlc-sandbox: ";
pub const SANDBOX_DENIED_PREFIX: &str = "jlc-sandbox-denied: ";
```

**〔★★★★ 为什么必须分开〕**

| | 处置 |
|---|---|
| **失败** | 上层应「重试/降级/报环境问题」 |
| **拒绝** | 上层应「改策略/升权」 |

**〔★★★ 两者处置**完全不同** → 必须可区分。〕**

### 2.2 ★★★★★ 为什么**不能**复用退出码 126

**〔★★★★ 用户命令也能 `exit 126` → 退出码不唯一 →〕**
**必须配 stderr 前缀才能证明「是沙箱拒绝」**（第 91 项的结论）。

### 2.3 ★★★★ 两个前缀**互不为前缀**（结构性保证）

```text
"jlc-sandbox: "         ← 含冒号
"jlc-sandbox-denied: "  ← 以 "jlc-sandbox-" 开头，不含冒号
```

**〔★★★★ 天然不会互吞。**但仍显式排除**以提高可读性与防御性：〕**

```rust
s.starts_with(SANDBOX_FAILED_PREFIX) && !s.starts_with(SANDBOX_DENIED_PREFIX)
```

---

## 三、★★★★ Rust 侧的纯逻辑函数（可测）

```rust
pub fn stderr_says_denied(stderr: &str) -> bool
pub fn stderr_says_failed(stderr: &str) -> bool
```

**〔★★★★ 只在**行首**匹配〕** 命令可以 `echo "前缀 jlc-sandbox-denied: fake"` →
若中间匹配 → **伪造拒绝**。

**〔★★★ Windows 的 `\r\n`〕** 按 `\n` 切之后行尾带 `\r` → 但前缀在**行首** → 不受影响。

**〔★★★★ 本项目第 12 次用「把不可观测的逻辑抽成可测纯函数」。〕**

---

## 四、★★★★ main.rs 的 4 处拒绝路径改用新前缀

| 行 | 改前 | 改后 |
|---|---|---|
| `:171` | `jlc-sandbox: --check-full-access ...` | **`jlc-sandbox-denied: ...`** |
| `:220` | `jlc-sandbox: REPAIR_REFUSED —— 路径不存在` | **`jlc-sandbox-denied: ...`** |
| `:229` | `jlc-sandbox: REPAIR_REFUSED —— 不是目录` | **`jlc-sandbox-denied: ...`** |
| `:257` | 同上 | **`jlc-sandbox-denied: ...`** |

**〔★★★★ 未改的（正确保留）〕**
- `:153` 沙箱失败 → `jlc-sandbox: `（保持）
- `:618` 保护失败 → `jlc-sandbox: `（保持）
- 所有 `jlc-sandbox-note: ` 诊断 → **既不是失败也不是拒绝**（保持）

---

## 五、★★★★ TS 侧同步

```typescript
export const SANDBOX_DENIED_PREFIX = 'jlc-sandbox-denied:';

export function hasDeniedPrefix(stderr: string): boolean { ... }
```

### 5.1 新顺序

```text
⓪-1 拒绝前缀 → denied（basis = 'stderr-denied-prefix'）
⓪   失败前缀 → sandbox-failed（basis = 'stderr-prefix'）
①   125 无前缀 → command-failed（ambiguous）
②   126 无前缀 → command-failed（ambiguous）
③   无退出码 → sandbox-failed
④   0 → succeeded
⑤   其它 → command-failed
```

**〔★★★★ 三种情况全部可区分：拒绝 / 失败 / 命令自己的 125·126。〕**

**〔★★★ 为什么显式先查拒绝（虽然不互为前缀）〕** 防止将来「失败前缀被改宽」时把拒绝吞掉。

---

## 六、测试

### 6.1 Rust（1,232 个，新增 9 个）

| 测试 | 覆盖 |
|---|---|
| `two_prefixes_are_distinct` | ★★★★★ 两个前缀不同 + 精确值 |
| **`failed_prefix_is_not_a_prefix_of_denied`** | ★★★★★ **结构性保证** |
| `stderr_says_denied_only_for_denied_prefix` | 只认拒绝前缀 |
| `stderr_says_failed_only_for_failed_prefix` | 只认失败前缀 |
| **`prefixes_matched_at_line_start_only`** | ★★★★★ **中间出现不算**（防伪造） |
| `prefixes_match_on_any_line` | 多行任意一行 |
| `windows_crlf_is_handled` | `\r\n` |
| `denied_and_failed_are_mutually_exclusive_per_line` | 互斥 |
| **`note_prefix_is_neither`** | ★★★★ **诊断前缀不算** |

### 6.2 TS（1,854 个，新增 8 个）

| 测试 | 覆盖 |
|---|---|
| **★ `拒绝前缀 -> denied`** | **第 92 项恢复** |
| `拒绝前缀优先于失败前缀检查` | 顺序 |
| `失败前缀 -> sandbox-failed（不是 denied）` | 对照 |
| **★ `无任何前缀 + 126 -> command-failed`** | **第 91 项保护不回退** |
| `诊断前缀既不是拒绝也不是失败` | 防误判 |
| `拒绝前缀只在行首匹配` | 防伪造 |
| `hasDeniedPrefix 与 hasSandboxPrefix 互不吞并` | 结构 |
| `两个前缀常量互不为前缀` | 结构 |

---

## 七、破坏验证（`break-test-deniedp.cjs`）

| # | 破坏 | 预期 |
|---|---|---|
| **①** | **拒绝前缀 = 失败前缀** | 捕获 |
| **②** | **`stderr_says_denied` 也匹配失败前缀** | 捕获 |
| **③** | **`stderr_says_failed` 也匹配拒绝前缀**（`&&` → `\|\|`） | 捕获 |
| **④** | **失败前缀改成 `"jlc-sandbox"`**（吞掉 note） | 捕获 |
| ⑤ | 只改注释 | 不误报 |

**〔★★★★ 另外验证接线〕** `main.rs` 拒绝路径 ≥ 4 处用新前缀 / TS 有新常量与函数

---

## 八、遗留

| 项 | 说明 |
|---|---|
| **★★★ `jlc-sandbox-note:` 仍未在 TS 侧显式排除** | ⚠️ 当前靠「前缀不匹配」天然排除，但无显式测试 |

### 8.1 ★★★★★ 如实标注

**〔做到〕**
- 两个专属前缀（Rust + TS）
- 4 处拒绝路径改前缀
- 两个纯逻辑判定函数
- **17 个新测试**（Rust 9 + TS 8）
- **1,232 Rust + 1,854 TS 全过**

**〔★★★★ 效果〕**
**`denied` 分类**恢复** —— 且**不破坏第 91 项的误判修复**：**
- 有拒绝前缀 → `denied`（沙箱拒绝）
- 有失败前缀 → `sandbox-failed`（沙箱坏了）
- 都没有 + 125/126 → `command-failed`（数字不可信）

**〔★★★ 三种情况全部可区分 —— 这是第 91 + 92 两项合起来的完整解。〕**
