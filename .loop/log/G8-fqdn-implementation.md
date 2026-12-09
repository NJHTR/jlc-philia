# G8-fqdn 实现日志：FQDN 形态的机器名脱敏（死代码 → 真实现）

**日期**：阶段二第 57 项（**清理项**，非原始缺口）
**来源缺口**：**G8-fqdn**（`USERDNSDOMAIN` 的处理是死代码；真实域环境的 FQDN 形态未测）
**源码依据**：
- 我方 `setup_error.rs` 原 `collect_computer_names`（死代码段）
- **〔★ codex 与 DSH 都没有任何 FQDN 相关处理〕**（G8 轮已 grep 确认）

---

## 一、★★★★★ 死代码的确切形态

```rust
if let Ok(fqdn) = std::env::var("USERDNSDOMAIN") {
    let _ = fqdn; /* 域名本身不脱敏（它不标识机器） */
}
```

**〔★★★ 问题〕**
注释说「**这里只补 FQDN 的主机部分**」，但代码**什么都没做** ——
读了一个变量然后丢弃。

---

## 二、★★★★★ 实测：本机未加入域

```text
COMPUTERNAME       = "NJHTR"
USERDNSDOMAIN      = (未设置)
USERDOMAIN         = "NJHTR"
Primary Dns Suffix = (空)
Connection-specific DNS Suffix = tail06d412.ts.net   ← 非域
```

**→ 未加入域 → FQDN 形态（`ACME-PC.acme.local`）**不会**出现。**

---

## 三、★★★★★ 判断：不删，而是真正实现

### 3.1 为什么「把域名加进脱敏列表」是错的修法

**〔★★★ 域名本身不标识机器〕**
`acme.local` 是**组织信息** →
脱敏它会让**所有同域机器**的日志都变成 `<host>` →
**过度脱敏，损害诊断**。

### 3.2 ★★★ 为什么短名不够（这是**真实的漏脱敏**）

**文本 `\\ACME-PC.acme.local\share`：**

```rust
// redact_computer_names 的词边界检查
let after_ok = i + n_len >= bytes.len() || !is_word_continuation(bytes[i + n_len]);
// is_word_continuation('.') == true   ← ★
```

**→ 短名 `ACME-PC` 后面紧跟 `.` → 判为「不匹配」→ **机器名原样留下**。**

### 3.3 ★★★★ 正确修法：把 FQDN **整体**加入候选名

```rust
names.push(format!("{short}.{domain}"));
```

**→ `redact_computer_names` 的**最长优先**规则会先尝试整个 FQDN →
`ACME-PC.acme.local` 被完整匹配替换。**

---

## 四、★★★★★ 破坏验证暴露的**真实覆盖缺口**（本项最大收获）

### 4.1 现象

**第一版破坏验证：场景①③⑤ 全部「没被抓到」。**

```
[1 FQDN candidate not appended]     65 passed  FAIL
[3 domain collected as candidate]   65 passed  FAIL
[5 empty candidate accepted]        65 passed  FAIL
```

### 4.2 ★★★★★ 根因（与 G10 的 hang 不同，这是覆盖缺口）

**收集逻辑**直接读环境变量**：**

```rust
fn collect_computer_names() -> Vec<String> {
    let short = std::env::var("COMPUTERNAME").ok();   // 非空
    let domain = std::env::var("USERDNSDOMAIN").ok(); // ★ None
    ...
}
```

**〔后果〕**
- 场景①「不加 FQDN」→ `domain` 是 `None` → **分支根本进不去** → 改不改都一样
- 场景③「加域名」→ 同理，`!domain.is_empty()` 不进入
- 场景⑤「接受空名」→ `COMPUTERNAME` 非空 → `!s.is_empty()` 与 `true` **行为相同**

**→ 「域名非空才加 FQDN」「空名要过滤」这两条规则**从来没被直接测过**。**

### 4.3 ★★★★★ 修法：参数化

```rust
fn collect_computer_names_from(short: Option<&str>, domain: Option<&str>) -> Vec<String>

fn collect_computer_names() -> Vec<String> {   // 薄包装
    collect_computer_names_from(
        std::env::var("COMPUTERNAME").ok().as_deref(),
        std::env::var("USERDNSDOMAIN").ok().as_deref(),
    )
}
```

**→ 任意组合都能测 → 破坏验证也能命中。**

**〔★★ 这是「把环境依赖挤到最外层」的一般性做法〕**
纯逻辑（可完整测试）+ 薄包装（读环境）。

**〔★★★★ 参数化后还补了一条「包装等价」测试〕**
```rust
assert_eq!(collect_computer_names(),
           collect_computer_names_from(short.as_deref(), domain.as_deref()));
```
**→ 防止「参数化测试全过、但包装读错变量名」。**

---

## 五、测试（979 个，新增 19 个）

| 组 | 数量 | 覆盖 |
|---|---|---|
| **★★★★★ FQDN 语义（环境无关）** | 8 | **短名不匹配 FQDN（锁定漏脱敏）** / **FQDN 候选匹配整体** / 短名形态仍匹配 / 自由文本中部 / **域名本身不收集** / 域环境才收集 FQDN / 无空项 / 无重复 |
| **★★★★★ 参数化收集** | 11 | 只有短名 / **短名+域名 → 两条** / **只有域名 → 空** / 都没有 / **空白短名被拒** / **空白域名被拒** / trim / 去重 / **包装等价** / 包装读对变量名 |

### 5.1 ★★★★★ 最关键的测试：锁定「短名覆盖不了 FQDN」

```rust
#[test]
fn short_name_alone_does_not_match_fqdn() {
    let out = redact_computer_names(
        r"\\ACME-PC.acme.local\share",
        &names(&["ACME-PC"]),   // 只有短名
    );
    assert_eq!(out, r"\\ACME-PC.acme.local\share",
        "★★★★★ 短名不该匹配 FQDN 形态（这是真实漏脱敏，需显式加 FQDN 候选）");
}
```

**〔★ 为什么这条重要〕**
它**锁定当前行为** ——
若将来有人「优化」词边界逻辑（比如去掉 `.`），
这个测试会提醒他：**短名覆盖不了 FQDN，必须显式加 FQDN 候选。**

---

## 六、★★★★★ 一个更严重的工程缺陷：检查脚本会打断运行中的破坏验证

### 6.1 现象（本轮实测）

**破坏测试在后台运行时，我调用了 `check-breaktest-state.cjs` →**

```text
⚠ 恢复了 1 个源文件 —— **请重跑对应的破坏验证**
```

**→ 它把**正在运行的**破坏测试的源文件强行恢复了！**

### 6.2 ★★★★★ 为什么这是严重缺陷

**它会让**正常运行的破坏验证静默失效**。**

**〔具体机制〕**
1. 破坏脚本注入 bug → 源文件 A
2. 脚本开始跑测试
3. **检查脚本被调用** → 判定「不一致 → 中断残留」→ 恢复源文件 B（正常代码）
4. 正在跑的测试读到 **B** → **破坏被抹掉了**
5. 结果报告「没抓到」→ **但其实是破坏被删了**

**〔★★★ 这比「漏判」更危险〕**
结果看起来是「通过/不通过」，但**实际无意义**。

### 6.3 ★★★★★ 修法：默认只报告，修改需要 `--repair`

```text
node check-breaktest-state.cjs           → 只报告（不修改任何文件）
node check-breaktest-state.cjs --repair  → 执行恢复（人工确认后）
```

**〔★★ 两处都改了〕**
1. **源文件恢复** → 受 `REPAIR` 控制
2. **`.active` 标记删除** → 也受 `REPAIR` 控制
   （第一版无条件删除 → 正在运行的脚本失去标记 → 它自己的 finally 清理会失效）

**〔★ 判据〕三态结论**
| 状态 | 默认模式 | `--repair` |
|---|---|---|
| 干净 | exit 0 | exit 0 |
| 源文件与备份一致 | 删残留备份（安全） | 同 |
| **源文件不一致** | **只报告，exit 1** | **恢复，exit 1** |

**〔★★★★ 为什么「源文件与备份一致 → 删 backup」在默认模式也安全〕**
源文件与备份**相同** → 说明破坏已结束（脚本的 finally 恢复了源文件）→
删除残留的 backup 文件**不改变任何源文件** → 安全。

### 6.4 ★★★★★ 实测验证修复有效

**〔模拟「不一致」状态〕**
```
源文件含 SIMULATED-BREAK 标记 + 备份存在 + .active 存在
```

**〔默认模式〕**
```text
❌ .bt-backup-g8f.active: 中断标记残留 —— **未删除**（只报告）
❌ 1 个源文件疑似中断残留 —— **未修改任何文件**
exit: 1

★ 源文件**未被修改**（仍有标记）: OK ✅
★ 返回非零（提示人工处理）: OK ✅
```

**〔--repair 模式〕**
```text
⚠⚠ .bt-backup-g8f: 源文件 ... **与 backup 不一致** → (--repair) 从 backup 恢复
⚠ 恢复了 1 个源文件（--repair）

★ --repair 已恢复源文件: OK ✅
★ 备份已清理: OK ✅
```

---

## 七、★★ 一次中断造成的源文件污染（已核实恢复）

**〔过程〕**
1. 后台破坏测试运行中被检查脚本恢复源文件
2. 我杀掉后台任务
3. **逐项校验源文件完整性**（8 项 + 括号平衡）→ **SOURCE CLEAN**
4. 基线全量测试 → **979 passed**

**〔★★★ 教训：中断后必须〕**
1. 查 `.active` / `.backup` 残留
2. **逐项校验源文件**（不能只看「文件存在」）
3. 重跑基线测试
4. 再重跑破坏验证

---

## 八、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| **★★★★★ 真实域环境未实测** | ⚠️ 本机 `USERDNSDOMAIN` 未设置 → **FQDN 路径的真实效果无法观测** |
| **★★★ FQDN + UNC 组合** | ⚠️ `\\ACME-PC.acme.local\share` 只在**单元测试**里验证，真实域环境未跑 |
| **★★ 去重场景** | ⚠️ 精确重复实际不会出现（短名 ≠ 短名.域名）→ 去重逻辑不可观测 |

### 8.1 ★★★ 必须诚实标注的状态

**〔本项做到了〕**
- ✅ 死代码 → **真实现**（FQDN 候选收集）
- ✅ **参数化**，环境无关，19 个测试
- ✅ 破坏验证 6 个可捕获场景全部命中
- ✅ 修复了**检查脚本会打断运行中测试**的严重缺陷

**〔本项没做到〕**
- ❌ **真实域环境的端到端** —— 本机未加入域

**〔★ 与 G5-elevated / G9-verify 同类：受环境限制。〕**
但**本项的环境依赖已被参数化消除** ——
「域名非空才加 FQDN」这条规则**在纯逻辑层被完整验证**，
只是「真实的域机器上跑一次」没法做。

---

## 九、下一步

**剩余缺口（全部为接线/环境类）：**
| # | 缺口 | 性质 |
|---|---|---|
| **IPC-client** | IPC 客户端整体未实现（建管道/起 helper/收发帧） | **大块** |
| G5-elevated | 提权端到端未实测 | 环境限制 |
| G4-wire | 哈希未注入 + 门禁无调用方 | 接线 |
| G9-verify | WFP 读回校验 | 需提权 |
| G8-fqdn-env | 真实域环境端到端 | 环境限制 |

**~~G8-fqdn~~ 本项已修复（参数化实现 + 检查脚本缺陷修复）。**
