# G13-read 实现日志：D2 读隔离的检测

**日期**：阶段二第 42 项
**来源缺口**：**G13-read**（`DenyAceKind::Read` 的检测与写入未实现）
**源码依据**：`codex-rs/windows-sandbox-rs/src/acl.rs`（1171 行）
- `:455`（`dacl_has_read_deny_for_sid`）
- `:459`（`FILE_GENERIC_READ | GENERIC_READ_MASK`）
- `:463`（`DenyAceScope { EffectiveForSid, Any }`）
- `:468`（**`dacl_has_deny_mask`** —— 通用内核）
- `:482-487`（`GENERIC_MAPPING`）
- `:494`（`AceType != ACCESS_DENIED_ACE_TYPE`）
- `:498-503`（`EffectiveForSid` 的两条过滤）
- `:504-505`（**`MapGenericMask`**）
- `:506`（`(ace.Mask | denied_mask) & deny_mask`）
- `:1022`（`add_deny_read_ace`）
- `:916`/`:926`（`ensure_handle_is_not_filesystem_root` —— Read 的额外保护）
- `:39`/`:43`/`:47`/`:52`（`GENERIC_MAPPING` / `MapGenericMask` / `FILE_ALL_ACCESS` / `FILE_GENERIC_EXECUTE` 的 import）

---

## 一、★★★ 修的是什么

**之前 `DenyAceKind::Read` 的检测明确返回 `Err("未实现")`。**

**〔这是「诚实的不实现」，但不是完整实现〕**
D2（读隔离）是**沙箱读限制的核心** —— 没有它，沙箱可以读任意文件。

---

## 二、★★★★★ 一个关键的架构改进：重构为通用内核

### 2.1 我原本的实现

```rust
pub unsafe fn dacl_has_write_deny_for_sid(dacl, sid) -> bool {
    // 直接内联了「遍历 + 过滤 + 掩码交集」的全部逻辑
}
```

### 2.2 问题

**若为 Read 再写一份** → **两份几乎相同的代码** → 将来改一处忘另一处 →
**逻辑漂移**（本项目已经踩过这个坑：`write_allow_ace` vs `write_deny_ace`）。

### 2.3 修正：抽出通用内核（照 codex `:468`）

```rust
unsafe fn dacl_has_deny_mask(dacl, scope: DenyAceScope, deny_mask: u32) -> bool {
    // 遍历 + 过滤 + MapGenericMask + 掩码交集
}

pub unsafe fn dacl_has_write_deny_for_sid(dacl, sid) -> bool {
    dacl_has_deny_mask(dacl, DenyAceScope::EffectiveForSid(sid), DenyAceKind::Write.mask())
}

pub unsafe fn dacl_has_read_deny_for_sid(dacl, sid) -> bool {
    dacl_has_deny_mask(dacl, DenyAceScope::EffectiveForSid(sid), DenyAceKind::Read.mask())
}
```

**→ 两个包装只是「换掩码」，内核只有一份。**

---

## 三、★★★★★ `MapGenericMask` 为什么是这个内核的关键

### 3.1 ACE 掩码的两种形式

| 形式 | 例子 | 含义 |
|---|---|---|
| **具体位** | `FILE_READ_DATA` 0x00000001 | 一个具体权限 |
| **`GENERIC_*` 位** | `GENERIC_READ` 0x80000000 | **一组**具体权限 |

### 3.2 不展开会怎样

**若 ACE 写的是 `GENERIC_READ`，而 `deny_mask` 只含具体位（不含 GENERIC 位）→
直接 `&` 会漏判。**

**（实测：`GENERIC_READ` = 0x80000000，而 `FILE_GENERIC_READ` = 0x00120089 ——
两者 `&` 的结果是 0x00000000，**完全不命中**。）**

**→ 必须 `MapGenericMask` 把 `GENERIC_READ` 展开成
`FILE_READ_DATA | FILE_READ_ATTRIBUTES | FILE_READ_EA | READ_CONTROL | SYNCHRONIZE`。**

### 3.3 ★★ 为什么是 `ace.Mask | denied_mask`

**保留原始位 + 展开后的位 → 两种写法都能命中。**

**〔若只用展开后的值〕**
ACE 里写的是**具体位**（如 `FILE_READ_DATA`）→ `MapGenericMask` 不会改它
（它只展开 GENERIC 位）→ 仍然命中。
**→ 但若未来掩码含 GENERIC 位，只用展开值会漏掉原始位。**

**→ codex `:506` 用「或」是最稳妥的。**

**破坏场景⑦（改成只用 `denied_mask`）→ 被抓。**

### 3.4 ★ 需要两个新常量

| 常量 | 值 | 来源 |
|---|---|---|
| `FILE_GENERIC_EXECUTE` | `0x0012_0020` | windows crate `1179808`（**实测读取，非手写**） |
| `FILE_ALL_ACCESS` | `0x001F_01FF` | windows crate `2032127`（**实测读取，非手写**） |

**〔为什么必须实测取值〕**
这两个是**组合位掩码**，手写极易出错。
→ 直接从 windows crate 的常量定义里读。

---

## 四、★★★ `DenyAceScope`（照 codex `:463`）

```rust
pub enum DenyAceScope {
    EffectiveForSid(*mut c_void),   // 只匹配指定 SID 的有效 deny
    Any,                            // 任何 SID 的 deny
}
```

**〔★ 为什么需要 `Any`〕**
有些检查关心「**任何** SID 是否被 deny」（不区分是谁）——
例如「这个目录是否被任何 Deny 规则保护」。

**有测试 `deny_scope_any_matches_other_sid`：
`EffectiveForSid` 不匹配别的 SID，`Any` 匹配。**

---

## 五、★★★ 写入 D2 仍然未实现（诚实的不实现）

### 5.1 为什么不同步实现

**codex 的 `add_deny_ace` 对 Read 有一个**额外保护**：**
```rust
if matches!(kind, DenyAceKind::Read) {
    ensure_handle_is_not_filesystem_root(&handle, path)?;   // :916 / :926
}
```

**〔为什么这个保护是必需的〕**
在**文件系统根**上设 `deny-read` → **整个盘不可读** → 系统近乎瘫痪。

**〔为什么不能马上实现〕**
那个保护需要 **A12 的 `root_guard`** 接线 —— 那是单独一项工作。

### 5.2 处置

**明确报错，且错误信息说清三件事：**
1. 是「**写入**」未实现（不是检测）
2. 「**检测已实现**」
3. 为什么没实现（「需先接 root_guard 保护」）

**有测试 `win_deny_backend_read_write_rejection_is_accurate`
（断言错误含「写入」「检测已实现」「root_guard」）+ 破坏场景⑥。**

**→ 这是「诚实的不实现」而不是「假装实现」。**

---

## 六、测试（51 个，新增 8 个）

| 新增测试 | 覆盖 |
|---|---|
| **`dacl_detects_read_deny_ace`** | ★★★★★ 检测到 deny-read |
| `read_deny_detection_does_not_match_write_deny_only` | ★★★ 纯 DELETE 不算 deny-read |
| `read_deny_ignores_inherit_only` | ★★★ inherit-only 不算 |
| `read_deny_rejects_allow_ace` | ★ allow 不算 deny |
| **`read_and_write_deny_are_detected_independently`** | ★★★ 只 deny read 时两侧都为 true（记录 STANDARD_RIGHTS 事实） |
| **`generic_read_bit_is_expanded_by_map_generic_mask`** | ★★★★★ `GENERIC_READ` 位的 deny 能被检测到 |
| **`deny_scope_any_matches_other_sid`** | ★★ `Any` vs `EffectiveForSid` |
| **`win_deny_backend_read_detection_is_now_implemented`** | ★★★★★ 真实读 DACL（不需提权） |
| `win_deny_backend_read_write_rejection_is_accurate` | ★★★ 写入报错信息准确 |

**〔★ 真正可执行的部分〕**
所有 `MemDacl` 内存构造的测试 + `has_deny_ace` 读真实目录 DACL。

---

## 七、破坏验证（`break-test-g13read.cjs`）

| # | 破坏 | 期望 |
|---|---|---|
| **①** | **`MapGenericMask` 不展开** | 被抓 |
| **②** | **read 检测用 write 掩码** | 被抓 |
| **③** | 不跳过 inherit-only | 被抓 |
| **④** | 不区分 ACE 类型 | 被抓 |
| **⑤** | `EffectiveForSid` 不比较 SID | 被抓 |
| **⑥** | 写入 D2 静默（不报错） | 被抓 |
| **⑦** | 只用展开值（丢掉原始位） | 被抓 |
| ⑧ | 只改注释 | 不误报 |

**〔★ 本轮的锚点全部用 `sliceLines(行号)` 提取 —— 不再手写。〕**
（上一轮手写锚点出错三次的教训）

---

## 八、★★★ 工程改进（本轮采用的两个做法）

### 8.1 用生成器脚本产出破坏测试

**〔为什么〕**
上一轮手写锚点反复出错（缩进 + 全角字符 + 注释内容都要精确匹配）。

**〔做法〕**
用 `gen-g13r.cjs` 生成 `break-test-g13read.cjs` ——
所有锚点用 `JSON.stringify()` 编码，避免转义问题。

### 8.2 检查器映射表同步更新

**〔上一轮的教训〕**
`.bt-backup-g12` 漏了映射 → 检查器无法自动恢复。

**〔本项做法〕**
生成破坏脚本的**同时**补映射表：`.bt-backup-g13read` → `acl_win.rs`。

---

## 九、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| **★★★ `write_deny_ace` 的 Read（D2 写入）** | ⚠️ **未实现**（需先接 `root_guard` 保护） |
| **★★★ `add_deny_read_ace` 的真实调用** | ⚠️ 未执行（需提权） |
| **`MapGenericMask` 的真实展开结果** | ⚠️ 用内存 DACL 测了「机制生效」，但**没有逐位验证展开后的值** |
| **`ensure_handle_is_not_filesystem_root` 的真实行为** | ⚠️ 未实现（依赖 A12） |
| **D2 的实际读拦截效果** | ⚠️ 未验证（需提权 + 真实沙箱进程） |

### 9.1 ★★ 一个仍未闭环的依赖

**D2 的写入依赖于 A12 的 `root_guard`。**

**〔A12 已实现〕** `root_guard.rs` 有 `ensure_handle_is_not_root` / `ensure_not_root_path`。
**〔但未接线到 ACL 写入〕**
`write_deny_ace` 的 Read 分支没有调用 A12 的检查 → 所以**不敢实现写入**。

**→ 这是下一个明确动作：把 A12 的 root_guard 接进 `write_deny_ace` 的 Read 分支。**

---

## 十、下一步

**剩余缺口（8 个）：**
| # | 缺口 |
|---|---|
| **G13-read-write** | **D2 的写入未实现**（需接 A12 root_guard）← **本项新增** |
| G3 | A7 状态文件未加保护 ACL |
| G4 | S1 helper 签名校验 |
| G5 | H1 提权场景 ACL |
| G6 | U1 `validate_current()` |
| G7 | U1 提权检测 / 安装锁 / COM 初始化 |
| G8 | S4 `COMPUTERNAME` 脱敏 |
| G9 | S4 错误码 24 vs 22 |
| G10 | H3 `wait_for_complete_frame` |
| G11 | W1 与 W3 安装编排未合并 |
