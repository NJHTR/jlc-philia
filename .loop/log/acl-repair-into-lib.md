# `acl_repair` 移入库 + 补测试（第 86 项）

**日期**：阶段二第 86 项
**来源缺口**：**库测试保护不到 CLI** —— `acl_repair.rs` 781 行**零单测**，且不在库里
**源码依据**：无外部源码（本项目自身的架构缺口）

---

## 一、★★★★★ 缺口的发现过程

### 1.1 用「孤儿函数审计」找缺口

**〔方法〕** 统计所有 `pub fn` 的「生产调用次数」（排除 `#[cfg(test)]` 之后的部分）→
得到 147 个「零生产调用」。

**〔★★★★ 但这 147 个大多是**库对外的公开 API**（供外部 crate 使用）→ 噪声太大。〕**

### 1.2 ★★★★ 换思路：看**入口**是否接上库

**〔检查 `main.rs`（1805 行的 CLI 入口）对 `jlc_sandbox::` 的引用〕**

```text
不同项: 0
```

**〔★★★★★ 整个 CLI **完全不调用库**。〕**

### 1.3 ★★★★★ 找到具体缺口

**〔`main.rs` 的模块声明〕**
```rust
mod acl_repair;   // ← 只属于 CLI
mod recon;        // ← 只属于 CLI
```

**〔而 `lib.rs` 里**没有**这两个模块〕**

| 文件 | 行数 | `#[test]` | 在库里？ |
|---|---|---|---|
| **`acl_repair.rs`** | **781** | **0** | ❌ |
| `recon.rs` | 194 | 0 | ❌ |
| `main.rs` | 1805 | 0 | — |

**〔★★★★★ `acl_repair.rs` 是 CLI 的**核心 ACL 修复逻辑**
（`grant_current_user_full_control` / `check_full_access` / `remove_foreign_package_aces`）
—— **781 行，零单测，1170 个库测试完全覆盖不到它。〕**

**〔★★★★ 这比「架构重复」更严重：不是「有重复」，而是「关键路径无测试」。〕**

---

## 二、★★★★★ 修法：移入库

### 2.1 为什么移入库是正确修法

| 方案 | 问题 |
|---|---|
| 在 `main.rs` 里加 `#[cfg(test)]` | ⚠️ 仍要 `cargo test --bins`，且库的测试仍覆盖不到 |
| **移入库** | ✅ ①`cargo test --lib` 可执行 ②不会编译两份 ③库的测试能保护 CLI |

**〔★★★★★ 选移入库。〕**

### 2.2 迁移步骤

1. `lib.rs` 加 `pub mod acl_repair;`
2. `main.rs` 的 `mod acl_repair;` → `use jlc_sandbox::acl_repair;`

**〔★★★★ 前置检查〕** `acl_repair.rs` 里**没有** `crate::` 引用 →
可直接移入（无路径断裂）。

**〔★★★ 实测：build OK。〕**

---

## 三、★★★★★ 抽出纯函数（本项目第 7 次用这个模式）

### 3.1 `is_foreign_package_sid` 的问题

```rust
fn is_foreign_package_sid(sid: PSID) -> bool {
    // ConvertSidToStringSidW(sid) -> 文本
    // LocalFree
    txt.starts_with("S-1-15-2-")     // ← 真正的逻辑就这一行
}
```

**〔★★★★ 要测它必须构造真实 SID → 测试依赖系统状态。〕**
**〔★★★ 而**真正的逻辑**只是「字符串前缀判断」。〕**

### 3.2 抽出

```rust
pub fn is_foreign_package_sid_text(txt: &str) -> bool {
    txt.starts_with("S-1-15-2-")
}
```

**〔★★★★ `is_foreign_package_sid` 只做「SID → 文本」转换，判断逻辑委托给纯函数。〕**

**〔★★★ 这是本项目第 7 次用「把不可观测的逻辑抽成可测纯函数」：
`build_startup_info` / `collect_computer_names_from` / `classify_ready_result` /
`apply_image_gate` / `compare_filter_snapshot` / `capture_spawn_error` / **本项**。〕**

---

## 四、★★★★★ 判据的两个致命方向

| 方向 | 后果 |
|---|---|
| **判据太宽**（只匹配 `S-1-15-`） | **误删 capability ACE** → 沙箱进程丢掉能力 → **功能异常** |
| **判据太窄**（要求固定长度） | **漏删外来包 ACE** → 外部包仍能访问工作区 → **隔离被绕过** |

**〔★★★★ 为什么前缀必须是 `S-1-15-2-` 而不是 `S-1-15-`〕**
- `S-1-15-1-*` 是 **capability SID**（能力）
- `S-1-15-2-*` 是 **package SID**（包）
- 若只匹配 `S-1-15-` → **会把能力 ACE 也删掉**

---

## 五、测试（1,179 个，新增 9 个）

| 测试 | 覆盖 |
|---|---|
| `foreign_package_sid_prefix_is_matched` | ★★★★★ `S-1-15-2-*` 正向 |
| **★★★★★ `capability_sid_is_not_foreign_package`** | **`S-1-15-1-*` 不能删** |
| `normal_user_sid_is_not_foreign_package` | 用户/组/SYSTEM/Everyone 不误删 |
| `malformed_sid_text_is_not_foreign_package` | 畸形输入 → 保守不删 |
| **★★★★★ `prefix_match_is_position_zero_only`** | **必须开头匹配，不能包含匹配** |
| `refused_outcome_is_never_verified` | ★★★★★ **`Refused` → `completed=false`** |
| `grant_failed_outcome_is_never_verified` | ★★★★ 同理 |
| `failure_variants_are_distinct` | ★★★★ 三变体可区分（决定退出码 126 vs 125） |
| **★★★★★ `verification_failed_is_the_dangerous_kind`** | **`completed=true` 但 `verified=false`** |

### 5.1 ★★★★★ 一个我自己写错的断言（实测发现）

**〔我写的〕**
```rust
assert!(!is_foreign_package_sid_text("S-1-15-2-x"), "前缀匹配不看后缀");
```

**〔★★★★ 实测：FAILED —— `S-1-15-2-x` **确实**以 `S-1-15-2-` 开头。〕**

**〔★★★ 断言与注释自相矛盾：注释说「不看后缀」，却断言 `false`。〕**

**〔★★★★ 修正〕** 改成**正向**用例：`assert!(is_foreign_package_sid_text("S-1-15-2-x"))`。

**〔★★ 说明〕** 后缀合法性由 Windows 的 SID 校验负责，本函数**只判前缀**。

---

## 六、破坏验证（`break-test-aclrep.cjs`）

| # | 破坏 | 预期 |
|---|---|---|
| **①** | **前缀太宽**（`S-1-15-` → 误删能力） | 捕获 |
| **②** | **前缀太窄**（`S-1-15-2-1-`） | 捕获 |
| **③** | **`contains` 代替 `starts_with`** | 捕获 |
| **④** | **`refused` 报 `completed=true`**（静默失败） | 捕获 |
| **⑤** | **`grant_failed` 报 `verified=true`** | 捕获 |
| ⑥ | 只改注释 | 不误报 |

**〔★★★★ 另外验证迁移〕**
- `lib.rs` 含 `pub mod acl_repair;`
- `main.rs` 用 `use jlc_sandbox::acl_repair;`（不再是 `mod`）

---

## 七、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| **★★★★★ `recon.rs`（194 行）仍不在库里、零测试** | ⚠️ 同类缺口，**下一项必修** |
| **★★★ `main.rs`（1805 行）本身零测试** | ⚠️ CLI 主流程仍无覆盖 |
| **★★ 其余库模块与 CLI 的重复实现（15 个 Win32 API）** | ⚠️ 架构级，需逐步统一 |

### 7.1 ★★★★★ 如实标注：**只解决了 781 行里的可测部分**

**〔做到〕**
- 781 行的模块**移入库**（测试框架可执行）
- **抽出 1 个纯函数** + 9 个测试（覆盖判据与构造器）
- 破坏验证 6 场景

**〔★★★★ 没做〕**
**`grant_current_user_full_control` / `remove_foreign_package_aces` 的端到端测试** ——
它们需要**真实改 DACL** → 需要**提权** + 会改系统的 ACL。

**〔★★★ 所以 781 行里**真正被测的不到 100 行**。〕**

**〔★★★★★ 但这一步的价值是：把「零测试」变成「有测试入口」，后续可逐步补。〕**

---

## 八、下一步

| 优先级 | 项 | 理由 |
|---|---|---|
| **高** | **`recon.rs` 移入库 + 补测试** | 同类缺口（194 行零测试） |
| 中 | `acl_repair` 的 DACL 端到端测试 | 需提权 |
| 低 | 统一 CLI 与库的重复实现 | 架构级 |

**→ 下一步：`recon.rs` 移入库。**
