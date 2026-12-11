# 退出码语义分类（第 89 项）

**日期**：阶段二第 89 项
**来源缺口**：**`map_exit_code` 的退出码语义歧义** —— 用户命令 `exit 126` 被上层误判成「沙箱拒绝」
**源码依据**：`docs/permission-sandbox-design.md:2136-2153`（§9.1 三路信号约定）

---

## 一、★★★★★ 缺陷（实测确认）

### 1.1 旧实现

```rust
fn map_exit_code(code: u32) -> u8 {
    if code == 5 {          // ERROR_ACCESS_DENIED
        EXIT_SANDBOX_DENIED // 126
    } else if code <= 255 {
        code as u8          // ★ 原样透出
    } else {
        1
    }
}
```

### 1.2 ★★★★★ 两个真实缺陷

| # | 缺陷 | 后果 |
|---|---|---|
| **①** | **用户命令 `exit 126` 原样透出 126** | 上层按 `126 => SANDBOX_DENIED` 判定 → **把命令失败误报成沙箱拒绝** |
| **②** | **用户命令 `exit 125` 原样透出 125** | 上层按 `125 => SANDBOX_UNAVAILABLE` → **把命令失败误报成沙箱坏了** |

**〔★★★★★ 后果〕** 上层会以为「策略拒绝」→ 去**降级策略 / 改配置** →
而实际只是**命令自己退出了 126**。

### 1.3 ★★★★ 还有第三个缺陷（实测发现）

```rust
} else if code <= 255 {
    code as u8
}
```
**〔★★★★ 超出 255 的退出码走 `else { 1 }` —— 这是对的。〕**
**〔★★★ 但 `code == 5` 的特判也有问题：命令自己 `exit 5` 会被映射成 126。〕**

---

## 二、★★★★★ 实测反证了一处**文档声称**

### 2.1 文档说的

**〔`design.md:2157-2161`〕**

| | codex | DSH | 我们 |
|---|---|---|---|
| 判定 | 关键词 + 退出码 | stderr 方言 + 127 | **独立退出码 125/126** |
| **误判** | 关键词易误命中 | 应用打印相同方言会误判 | **无** |

### 2.2 ★★★★★ 实测反证

**〔★★★★★ 「无」是**错的**。〕**
用户命令 `exit 126` → 退出码 126 → 与「沙箱拒绝」**完全相同** →
**上层无法区分** → **这就是误判**。

**〔★★★ 本项**不悄悄改文档**，而是：①修代码 ②在日志里记录文档声称错误。〕**

---

## 三、★★★★★ 修法：把「谁设的」变成显式参数

### 3.1 根因

**〔★★★★★ 退出码是**单一整数**，天然无法表达「谁设的」。〕**
**〔★★★ 只有**产生退出码的地方**才知道 → 必须由那里**显式传进来**。〕**

### 3.2 新 API

```rust
pub struct ExitClass {
    pub code: u8,
    pub sandbox_fault: bool,   // 是否沙箱自身出错
    pub denied: bool,          // 是否被沙箱拒绝
}

pub fn classify_exit(code: u32, from_sandbox: bool) -> ExitClass
```

**〔★★★★ `from_sandbox` 的语义〕**
- `true` → 125/126 按设计 §9.1 解释为沙箱语义
- `false` → **125/126 只是数字**，不得赋予沙箱语义

### 3.3 ★★★★ 为什么**保留** 125/126 这两个值

**〔★★★★ 设计 §9.1 的约定是「独立退出码 125/126」→ 已有上层按此判定 → **不能改值**（会破坏兼容）→ 而是**额外提供判定位**。〕**

### 3.4 ★★★★★ 上层必须怎么用

> **不能**只看 `code == 125/126` → 必须**同时**看 `sandbox_fault` / `denied`。
> 若**只拿到退出码**（无附加信息）→ 应当**保守地按 COMMAND_FAILED 处理**，
> 因为「把命令失败误报成沙箱拒绝」比反过来更危险
> （前者会让上层以为可以重试/降级，实际只是命令自己失败了）。

---

## 四、★★★★★ `map_spawn_failure`：区分「启动失败」与「命令退出」

### 4.1 关键洞察

| 场景 | 语义 | 映射 |
|---|---|---|
| **启动时 `ERROR_ACCESS_DENIED`(5)** | **沙箱拒绝**（命令还没跑） | → `126` + `denied = true` |
| **命令跑起来后自己 `exit 5`** | **命令失败** | → `5` + `denied = false` |

**〔★★★★★ **同一个数字 5，两种含义**。〕**

**〔★★★ 这是本项最容易搞错的边界 —— 专门有一条测试 `spawn_failure_vs_command_exit_are_distinct`。〕**

---

## 五、★★★★ 超出 u8 的退出码：归一成 1

```rust
let byte = if code <= 255 { code as u8 } else { 1 };
```

**〔★★★★ 为什么不能直接 `as u8`〕**
Windows 退出码是 u32 → `0x100 as u8` = **0** → **看起来像成功**！
**→ 归一成 1 更诚实。**

---

## 六、测试（1,223 个，新增 15 个）

| 测试 | 覆盖 |
|---|---|
| **★★★★★ `command_exit_126_is_not_denied`** | **本项存在的唯一理由** |
| **★★★★★ `command_exit_125_is_not_sandbox_fault`** | 同理 |
| `sandbox_exit_126_is_denied` | 沙箱产生才是拒绝 |
| `sandbox_exit_125_is_fault` | 沙箱产生才是失败 |
| **★★★★★ `same_number_different_meaning_by_origin`** | **同一数字两种含义** |
| `zero_is_success` | 0 |
| `ordinary_codes_pass_through` | 普通码原样（兼容） |
| **★★★★ `out_of_u8_range_normalizes_to_1`** | **`0x100` 不能变成 0** |
| `sandbox_fault_only_for_125` | 只有 125 |
| `denied_only_for_126` | 只有 126 |
| `spawn_access_denied_maps_to_denied` | 启动拒绝 |
| `spawn_other_errors_map_to_fault` | 其它启动失败 |
| **★★★★★ `spawn_failure_vs_command_exit_are_distinct`** | **同一数字 5 的两种含义** |
| `constants_match_design_doc` | 与 `design.md:2141-2142` 一致 |
| `is_command_result_covers_all_ordinary_codes` | `is_command_result` |

---

## 七、破坏验证（`break-test-exitc.cjs`）

| # | 破坏 | 预期 |
|---|---|---|
| **①** | **命令的 126 被标 `denied`**（原缺陷） | 捕获 |
| **②** | **沙箱的 126 不标 `denied`** | 捕获 |
| **③** | **沙箱的 125 不标 `fault`** | 捕获 |
| **④** | **超出 u8 截断成 0**（静默成功） | 捕获 |
| **⑤** | **启动拒绝不标 `denied`** | 捕获 |
| **⑥** | **其它启动失败不标 `fault`** | 捕获 |
| **⑦** | **`is_command_result` 取反** | 捕获 |
| ⑧ | 只改注释 | 不误报 |

**〔★★★★ 另外验证接线〕** main.rs 用库 / `classify_exit(_, false)` / 无本地 `ExitClass`

---

## 八、遗留

| 项 | 说明 |
|---|---|
| **★★★★ 上层（`local/` TS）尚未消费 `sandbox_fault` / `denied`** | ⚠️ Rust 侧已提供判定位，TS 侧需接线 |
| **★★★ `design.md:2160` 的「误判：无」是错的** | ⚠️ **需更新文档**（本项只记录，未改） |

### 8.1 ★★★★★ 如实标注

**〔做到〕**
- `ExitClass` + `classify_exit` + `map_spawn_failure`（纯逻辑，移入库）
- **15 个测试 + 8 个破坏场景**
- `main.rs` 已改为 `classify_exit(code?, false)`（**关键修复**）

**〔★★★★ 没做〕**
**TS 侧（`local/src`）消费新的判定位** ——
只改了 Rust 侧。TS 侧仍按退出码判定 → **误判仍在 TS 侧存在**。

**〔★★★ 这是必须如实说明的：Rust 侧已修正语义，但**消费方还没改**。〕**

### 8.2 ★★★★ 文档声称错误，但本项**不改文档**

**〔理由〕** 本轮只做代码；改 `design.md:2160` 是独立的文档项 →
**记录在日志与 state 里，留给下一步**。

---

## 九、下一步

| 优先级 | 项 | 理由 |
|---|---|---|
| **高** | **更新 `design.md:2160` 的「误判：无」** | 实测已反证 |
| 中 | TS 侧消费 `sandbox_fault` / `denied` | 需改 `local/src` |
