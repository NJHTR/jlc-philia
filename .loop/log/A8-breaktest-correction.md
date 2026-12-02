# A8 破坏验证重跑结果 + 结论修正

**日期**：阶段二第 18 项后续（修正 A8 日志里的错误结论）
**触发**：I5 那一轮的 `diag-compile-time` 诊断

---

## 一、★★★ 之前的错误结论（必须修正）

**A8 日志 §十 原本写：**

> ### 十、破坏验证：**无法稳定运行**（如实记录）
> **本模块的破坏验证无法稳定运行。**
> 原因：涉及 `unsafe` 系统调用 + panic unwind + 自定义内存 DACL 的 Drop 顺序。

**这个结论是错的。**

---

## 二、真正的根因（实测定位）

### 2.1 诊断脚本

```text
[预热] cargo build --release --lib      → 2361 ms
[基线] cargo test --release --lib       → 119 ms, exit=0
[破坏] 改一个常量后 cargo test          → 20564 ms, exit=101, 14 passed / 1 failed
```

**→ 破坏后完全正常（断言失败），耗时 20.5 秒。**

### 2.2 误判机制

**每一轮破坏都要重新编译整个 crate（约 20 秒）。**
而破坏脚本的超时是 **90 秒** —— 冷缓存/负载高时不够 → `spawnSync` 返回 `ETIMEDOUT` → 被判为 `hang`。

**→ 不是代码问题，是超时设置问题。**

### 2.3 修正

```javascript
// ① 开始时预热编译
spawnSync('cargo', ['build', '--release', '--lib'], { timeout: 600000 });

// ② 超时从 90s 提高到 180s
timeout: 180000
```

---

## 三、重跑结果（修正后）

```text
[预热] 编译耗时 4847 ms
[基线] 30 passed ✅

① INHERIT_ONLY_ACE 不跳过        → 29/1 failed  ✅
② 不检查 ACE 类型                → 29/1 failed  ✅
③ 不检查 mask 写位               → 29/1 failed  ✅
④ 用 GRANT_ACCESS                → 30 passed    ✅（符合预期的不可观测）
⑤ null DACL 时也撤销             → 30 passed    ✅（符合预期的不可观测）
⑥ AceCount 未变也写回            → 30 passed    ✅（符合预期的不可观测）
⑦ null DACL 不立即返回 false     → 💥 进程崩溃  ✅（有效捕获）
⑧ 非法 SID 静默默认 Everyone      → 28/2 failed  ✅
⑨ 无害改动                       → 30 passed    ✅

[恢复后] 30 passed ✅
[文件完整性] 54721 = 54721 ✅

判读：4 个破坏被捕获（3 断言失败 + 1 进程崩溃）
     + 3 个符合预期的不可观测
     + 无害改动通过 + 文件完整 → **true**
```

---

## 四、★★★ 三个「符合预期的不可观测」的实测理由

### 4.1 ④ `SET_ACCESS` vs `GRANT_ACCESS`：**行为本来就相同**

**我原以为：**
- `SET_ACCESS` = 替换（1 个 ACE）
- `GRANT_ACCESS` = 追加（2 个 ACE）

**实测（两个场景都验证）：**

| 场景 | `SET_ACCESS` | `GRANT_ACCESS` |
|---|---|---|
| 同 SID + 同 mask | 1 个 ACE | **1 个 ACE** |
| 同 SID + 不同 mask | 1 个 ACE | **1 个 ACE** |

**→ 两者在 ACE 数量上不可观测地区分。**

**微软的 `SetEntriesInAclW` 在这两种模式下对「同一 SID」都做了合并。**
它们的真实差异在其它维度（如对已存在 ACE 的 inheritance 处理），
而本模块的使用场景（单一 mask + 固定 inheritance）**不受影响**。

**→ 抓不到不是测试缺口，是「行为本来就相同」。**

**〔处置〕**
- 我方仍照抄 codex 用 `SET_ACCESS`（保持一致）
- 删除了之前那个错误的断言测试 `set_access_and_grant_access_differ_observably`
- 新增 `grant_access_also_merges_same_sid_same_mask` 记录实测事实

### 4.2 ⑤ null DACL 时也撤销：需真实 null DACL 目录

**为什么抓不到：**
`write_revoke_ace` 的 null DACL 分支只在 `GetNamedSecurityInfoW` 返回 null DACL 时走到。
**当前测试环境的真实目录都不会有 null DACL**（那是「所有人完全访问」的罕见显式设置）。

**且不能构造：**
要造出 null DACL 的真实目录，需要提权 + `SetNamedSecurityInfoW(dacl=NULL)`
—— 那正是 A8 曾经损坏 TEMP 的那类危险操作。

**→ 不可安全验证。**

### 4.3 ⑥ AceCount 未变也写回：需真实文件树观测继承传播

**为什么抓不到：**
「AceCount 未变」只在真实 DACL 上求值。
内存 DACL 测试能验证 `REVOKE_ACCESS` 让 AceCount 减少
（`revoke_access_removes_ace_and_decreases_count`），
但**无法验证「未变时不写回」的副作用**（继承 ACE 传播到子对象）——
那需要真实目录树。

**〔间接证据〕**
`revoke_access_on_absent_sid_keeps_count_unchanged` 证明了
「撤销不存在的 SID → AceCount 不变」这个**前提**成立。
那条 `if after_count == before_count { return Ok(()) }` 是 3 行显式早返回。

---

## 五、★★★ 发现并修正的第二个误判：「崩溃」被当成「无输出」

### 5.1 现象

场景⑦ 原本显示 **空白**（既不是 pass 也不是 fail）。

### 5.2 诊断

```text
exit: 3221225477  signal: null  error: none
结果: found=false  0 passed / 0 failed
```

`3221225477` = `0xC0000005` = **ACCESS_VIOLATION**。

**去掉 `dacl.is_null()` 早返回 → `GetAclInformation` deref 空指针 → 进程崩溃。**

### 5.3 修正：把 `crashed` 归为有效捕获

```javascript
const crashed = r.status === 3221225477
  || /0xC0000005/.test(out)
  || /ACCESS_VIOLATION/i.test(out)
  || (typeof r.status === 'number' && r.status >= 0xC0000000);
if (crashed) return { kind: 'crashed', ... };
```

**〔为什么崩溃也算抓到〕**
破坏让程序崩溃 = 测试/代码发现了问题，且**比断言失败更严重**（安全隐患的直接证据）。

---

## 六、修正后的测试数（25 → 30）

新增 5 个测试（`SET_ACCESS` / `REVOKE_ACCESS` 的语义验证）：

| 测试 | 覆盖 |
|---|---|
| `set_access_replaces_existing_ace_for_same_sid` | SET_ACCESS 后仍是 1 个 ACE |
| `grant_access_also_merges_same_sid_same_mask` | **实测：GRANT 也是 1 个**（记录事实） |
| `set_access_and_grant_access_differ_with_different_masks` | 不同 mask 下也相同（记录实测值） |
| `revoke_access_removes_ace_and_decreases_count` | REVOKE 让 AceCount 减 1（**A8 特例⑥ 的前提**） |
| `revoke_access_on_absent_sid_keeps_count_unchanged` | 撤销不存在的 SID → AceCount 不变（**特例⑥ 的前提成立**） |

**→ 后两个是**A8 特例⑥ 的间接证据**（虽然不能直接测「不写回」，但证明了触发条件的真实性）。**

---

## 七、★★★ 三条被推翻的结论（本项最重要的产出）

| # | 之前的错误结论 | 实测真相 |
|---|---|---|
| **1** | A8 破坏验证「无法稳定运行（panic unwind + unsafe + Drop）」 | **只是超时不足**（编译 20 秒 > 90 秒超时） |
| **2** | `SET_ACCESS` 替换 / `GRANT_ACCESS` 追加（1 vs 2 个 ACE） | **两者都合并成 1 个，行为相同** |
| **3** | 场景⑦「无输出」= 未知问题 | **进程崩溃（ACCESS_VIOLATION）**，是有效捕获 |

**〔方法论教训〕**
**「没抓到」有三种完全不同的原因，必须区分：**
1. **超时误判** → 提高超时 + 预热
2. **行为本就相同** → 记录实测事实，不硬造测试
3. **进程崩溃** → 归为有效捕获（比断言失败更严重）

**→ 不区分这四种，会把「环境问题」误记为「代码问题」，或把「崩溃」当成「没发现问题」。**

---

## 八、当前状态

```text
A8 系统调用层：30 个测试 + 破坏验证通过（4 捕获 / 3 符合预期的不可观测）
I5 系统调用层：15 个测试 + 破坏验证通过（7 捕获）
lib 单测总计：422
```

**〔下一步〕**
S1 系统调用层（`ShellExecuteExW`）—— 但 `runas` 会真的弹 UAC，测试绝不能真跑。
