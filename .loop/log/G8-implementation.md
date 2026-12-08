# G8 实现日志：`COMPUTERNAME` 脱敏

**日期**：阶段二第 51 项
**来源缺口**：**G8**（`S4 的 COMPUTERNAME 脱敏未实现`，出处标为「S4」= 我方自查）
**源码依据**：
- `codex-rs/windows-sandbox-rs/src/setup_error.rs:205`（`redact_home_paths`）
- `:207`（**只读 `USERNAME`**）
- `:222`（`redact_username_segments`）
- **〔★★★ codex 没有任何 `COMPUTERNAME` 相关代码〕**

---

## 一、★★★★★ 一个重要的核实结果

**先用 grep 扫 codex 全库：**

```text
=== 搜 COMPUTERNAME / computer_name / hostname / machine_name ===
（无任何匹配）
```

**→ codex 的 `setup_error.rs` 只有 `USERNAME` 脱敏（`:207`），**
**完全没有 `COMPUTERNAME`。**

**〔所以〕**
**G8 不是「从 codex 抄」，而是我方自查发现的缺口。**
融合设计文档把它标为来源「S4」——**这个标注是准确的。**

---

## 二、★★★ 为什么机器名也需要脱敏

| 泄漏项 | 后果 |
|---|---|
| **组织信息** | `ACME-DEV-042` → 能推断是哪家公司、哪个部门 |
| **网络拓扑** | `\\ACME-DC01\share` → 域控主机名 |

**而错误报告会被上报/贴到 issue 里 → 必须脱敏。**

---

## 三、★★★★★ 一个实测发现的复杂情况

### 3.1 实测环境

```text
COMPUTERNAME = "NJHTR"
USERNAME     = "NJHTR"     ← ★ 完全相同！
```

**→ 用户名与机器名**完全相同**。**

### 3.2 这带来一个真实的语义问题

**输入：** `\\NJHTR\Users\NJHTR\file.txt`
**（第一个 NJHTR 是机器名，第三个是用户名）**

**〔若先脱用户名（按路径段）〕**
两处都会变成 `<user>` → `\\<user>\Users\<user>\file.txt`
**→ 机器名的位置信息丢失。**

**〔若先按词边界脱机器名〕**
词边界会把**第二处** NJHTR 也匹配掉（前后都是 `\`）→
`\\<host>\Users\<host>\file.txt`
**→ 用户名被误标成机器名。**

### 3.3 ★★★★★ 正确解法：按**位置**而不是按顺序

**机器名的**可信位置**只有 UNC 路径的**首段**（`\\<machine>\...`）。**

```rust
pub fn redact_all(value: &str) -> String {
    let after_host = redact_unc_host(&value, &computers);   // ① 只脱 UNC 首段（精确）
    redact_username_segments(&after_host, &usernames)       // ② 再按段脱用户名
}
```

**〔结果〕** `\\NJHTR\Users\NJHTR\file.txt` → `\\<host>\Users\<user>\file.txt`
**→ 两个占位符含义分明。**

---

## 四、★★★ 三个新函数

### 4.1 `collect_computer_names`

```rust
std::env::var("COMPUTERNAME") → trim → 非空则收集
```

**〔★ 为什么不能复用 `collect_usernames`〕**
用户名与机器名是**两个不同的环境变量**：
- `USERNAME` → `C:\Users\<name>`
- `COMPUTERNAME` → `\\<name>\share`

### 4.2 `redact_computer_names`（按词边界）

**〔★★ 为什么不能复用 `redact_username_segments`（按段匹配）〕**
机器名出现在**多种形态**：
```text
\\NJHTR-PC\share\file        ← UNC 路径的第一段
在 NJHTR-PC 上运行失败          ← 自由文本中部
NJHTR-PC: error 5              ← 行首 + 冒号
```
**→ 按段匹配会漏掉「自由文本中部」与「行首」。**

**〔★★ 但纯字符串替换又会误替换〕**
机器名 `PC` → 会把 `PCAP` / `PCIE` / `NPC` 里的 `PC` 也替换 → **破坏诊断信息**。

**〔★★★ 所以按「词边界」〕**
一个匹配有效 ⟺ 前后**不是** `is_alphanumeric` / `-` / `_` / `.`

**〔★ 注意 `\` 与 `/` 算边界〕**
`\\NJHTR-PC\share` 里机器名紧贴反斜杠 → 必须能匹配。

### 4.3 `redact_unc_host`（只处理 UNC 首段）

**〔★★★ 为什么单独一个（不能复用 `redact_computer_names`）〕**
`redact_computer_names` 按词边界在**全文**替换 →
会把 `\\NJHTR\Users\NJHTR\file` 的**第二处**也替换掉
（前后都是 `\`，都是边界）→ **把用户名误标成机器名**。

**〔★ UNC 首段是机器名的唯一可信位置〕**
`\\<machine>\<share>\...` —— 首段**必然**是机器名。
→ 只在那里替换，精确且不会误伤。

---

## 五、测试（893 个，新增 19 个）

| 组 | 数量 | 覆盖 |
|---|---|---|
| **`redact_computer_names`** | 9 | UNC 路径 / 自由文本 / 行首 / **大小写不敏感** / **不替换子串** / **不替换更长名字前缀** / **不替换域名部分** / 多次出现 / 空列表 / 最长优先 / 斜杠边界 |
| **`redact_unc_host`** | 2 | **只碰首段** / **本地路径不碰** |
| **★★★★★ 组合** | 2 | **`redact_all` 两个都脱且含义分明** / 各种边界输入不 panic |
| **★★★ 写入验收** | 2 | **磁盘上不含机器名** / 收集函数契约 |

**〔★ 全部可在本环境真实执行〕**

### 5.1 ★★★ 两次测试数据错误（都是我的假设错了）

**〔错误 1〕** `redact_all_redacts_both_username_and_computer` 硬编码 `NJHTR-PC`，
但环境 `COMPUTERNAME` 是 `NJHTR` → 不匹配 → 断言失败。
**→ 修法：从环境变量构造输入。**

**〔错误 2〕** `computer_name_is_case_insensitive` 用 `\\njhtr-pc\share` + 列表 `["NJHTR-PC"]`
—— 这个是**显式列表**，不依赖环境，本身没问题。
真正的问题是**破坏锚点打错了函数**（见 §6.1）。

---

## 六、★★★★★ 三次破坏验证的判读修正

### 6.1 ★★★★★ 场景⑤：锚点打错了函数

**〔现象〕** 破坏「大小写敏感」后测试没抓到。

**〔根因〕**
我的锚点 `.any(|name| !name.is_empty() && segment.eq_ignore_ascii_case(name));`
只在 `redact_unc_host`（行 535）出现。
**而 ⑤ 要测的 `computer_name_is_case_insensitive` 测的是 `redact_computer_names`（行 423）。**

**→ 破坏打错了函数。**

**〔修法〕** 锚点改为 `if !slice.eq_ignore_ascii_case(name) {`（423 行）→ **立即抓到**。

**〔★★ 教训〕**
**破坏锚点必须精确到「被测的那个函数」** ——
同名逻辑出现在多个函数时，`replace` 只替换第一处 → 可能打错地方。

### 6.2 ★★★ 场景⑥：我误判为不可观测，实测推翻

**〔我的判断〕** 「单个 `\` 会走原样输出分支 → 行为等价」。

**〔实测〕** 破坏后 `chars[i] == '\\'` 对**单个反斜杠**也成立 →
`seg_start = i + 2` 会**越界** → panic →
`redact_all_never_panics_on_odd_input` 抓到。

**→ 改判为「被抓到」。**

### 6.3 ★★★ 场景⑦：确实是不可观测

**〔为什么〕** `collect_computer_names()` **已经过滤了空字符串** →
列表里永远不会有空名 → 去掉 `!name.is_empty()` 检查**行为不变**。

**〔★ 那这个检查还有用吗〕** 它是**防御性冗余** ——
若将来有人改了过滤逻辑，这里仍能挡住空名
（空名会匹配所有段 → 全部变成 `<host>` → 灾难）。
**→ 保留是对的，但当前不可观测。**

---

## 七、破坏验证（`break-test-g8.cjs`）

| # | 破坏 | 结果 |
|---|---|---|
| **①** | **不收集 COMPUTERNAME** | ✅ **3 个测试** |
| **②** | **UNC 首段不脱敏** | ✅ **3 个测试** |
| **③** | **`redact_all` 不含机器名** | ✅ 2 个测试 |
| **④** | **写入前不脱敏** | ✅ 2 个测试 |
| **⑤** | **大小写敏感** | ✅（修正锚点后） |
| **⑥** | **UNC 只判单反斜杠** | ✅（实测推翻我的判断） |
| **⑦** | 不检查空名 | ✅ **符合预期不可观测**（上游已过滤） |
| **⑧** | **词边界失效** | ✅ **3 个测试** |
| ⑨ | 只改注释 | ✅ 不误报 |

**7 个被抓 + 2 个不可观测**

---

## 八、★★★ 两次工程事故

### 8.1 替换块末尾多一个 `}`

**〔现象〕** `unexpected closing delimiter`（1532 行）。

**〔根因〕** 我的替换块末尾加了 `}`（本想作为 `mod tests` 结束），
但原有的 `}` 还在 → 多一个。

**〔排查过程（走了弯路）〕**
1. 先用「大括号深度」统计 → 每行都平衡，只在最后 -1
2. 再逐个函数检查 → **`write_setup_error_report` 和 `diagnose_helper_failure` 显示「2 行就闭合」**
   —— 这是**误报**（参数列表的多行让深度先归零）
3. 最后用 **rustc 的实际报错**定位 → 1449 行有多余 `}`

**〔★★ 教训〕**
**「大括号深度」不是可靠的定位工具** —— 参数列表、字符串里的 `{}` 都会干扰。
**→ 直接用 rustc 的报错行号。**

### 8.2 又一次 `...string`（避免了）

**〔这次没犯〕** 因为 §8.1 的修复用的是 `splice(idx, 1)`（单行删除），
不是 `splice(s, n, ...rep)`。

**〔★ 但要记住〕** 前两轮各犯过一次 → 以后所有 `splice` 都用数组。

---

## 九、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| **★★ 真实域环境** | ⚠️ 未测（`\\DC01.domain.local\share` 的 FQDN 形态） |
| **★★ `USERDNSDOMAIN` 的处理** | ⚠️ 代码里读了但**没用**（我留了个空分支）—— 如实记录 |
| **★ 机器名含中文/非 ASCII** | ⚠️ 未测 |
| **★ 错误报告的实际去向** | ⚠️ 未验证（是否真的被上报/贴 issue） |

### 9.1 ★★ 一个如实记录的瑕疵

**`collect_computer_names` 里有一段无用代码：**

```rust
if let Ok(fqdn) = std::env::var("USERDNSDOMAIN") {
    let _ = fqdn; /* 域名本身不脱敏（它不标识机器） */
}
```

**〔为什么留着〕** 注释说明「域名不脱敏」这个判断——

但**它确实是死代码**（读了一个变量然后丢弃）。

**〔如实标注〕** 这应该删掉或做成真正的 FQDN 处理。
**→ 记为遗留。**

---

## 十、下一步

**剩余缺口（4 个）：**
| # | 缺口 | 优先级 |
|---|---|---|
| G5 | H1 提权场景 ACL | 中 |
| G4 | S1 helper 签名校验 | 低 |
| G9 | S4 错误码 24 vs 22 | 低 |
| G10 | H3 `wait_for_complete_frame` | 低 |

**~~G8~~ 本项已修复（含 §9.1 的小瑕疵，如实记录）。**
