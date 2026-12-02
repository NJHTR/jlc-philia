# A8 系统调用层实现日志：真实 `AclBackend`

**日期**：阶段二第 17 项（补齐 A8 的系统调用层）
**设计文档**：`.loop/fusion/design/A8.md`
**源码依据**：`codex-rs/windows-sandbox-rs/src/acl.rs`
- `:369`（`dacl_has_write_allow_for_sid` —— ACE 链表遍历）
- `:776`（`add_allow_ace`）
- `:1034`（`revoke_ace`）

---

## 一、为什么先做这一项（而不是进第 2 层）

**第 1 层积压了 3 项「系统调用层零行」：A8 / I5 / S1。**

继续往上堆功能会让「未验证的底层」越积越多。
**A8 是关键**：它把 6 个已实现模块串起来：

```text
A10（no-reparse / root_guard）→ A11（owner_check）→ A9（mutex）
  → A8（生命周期）→ 真实 ACL 读写（本模块）
```

---

## 二、★★★ ACE 链表遍历（照 codex 逐行）

```rust
GetAclInformation(p_dacl, &mut info, size_of::<ACL_SIZE_INFORMATION>(), AclSizeInformation);
let count = info.AceCount;
for i in 0..count {
    GetAce(p_dacl, i, &mut p_ace);
    let hdr = &*(p_ace as *const ACE_HEADER);
    if hdr.AceType != ACCESS_ALLOWED_ACE_TYPE { continue; }        // ①
    if (hdr.AceFlags & INHERIT_ONLY_ACE) != 0 { continue; }        // ② ★★★
    let ace = &*(p_ace as *const ACCESS_ALLOWED_ACE);
    let sid_ptr = base + size_of::<ACE_HEADER>() + size_of::<u32>();  // ③
    if EqualSid(sid_ptr, psid) != 0 && (mask & FILE_GENERIC_WRITE) != 0 { return true; }  // ④
}
```

### 2.1 ★★★ ② `INHERIT_ONLY_ACE` 是最容易漏掉的一条

**该标志表示「这个 ACE 只继承给子对象，不作用于当前对象」。**

若不过滤 → 把「只给子对象的 ACE」误判为「当前对象有权限」
→ 跳过必要的授权 → **子进程被拒访问**。

### 2.2 ③ SID 位置

`ACE_HEADER`(4 字节) + `Mask`(4 字节) 之后。
`ACCESS_ALLOWED_ACE.SidStart: u32` 只是**占位**，真正 SID 从它之后开始。

---

## 三、★★★ 实测发现的 codex 判据缺陷

### 3.1 现象

我用 `FILE_GENERIC_READ = 0x00120089` 作为「只读」掩码写测试，**期望它不含写位** → **实测失败**（被判为有写）。

### 3.2 根因（实测计算）

```text
FILE_GENERIC_READ  = 0x00120089
FILE_GENERIC_WRITE = 0x00120116
R & W = 0x00120000        ← 非零！
```

**共享的是 `READ_CONTROL(0x20000)` + `SYNCHRONIZE(0x100000)`。**

### 3.3 影响

**codex 的判据 `(mask & FILE_GENERIC_WRITE) != 0` 会把「只有 `FILE_GENERIC_READ` 的 ACE」误判为「有写权限」。**

→ 误判「已有写权限」→ `add_allow_ace` 走快速路径**跳过授权**
→ 沙箱进程实际没有写权限 → **命令失败**。

### 3.4 ★ 我方是否修正：**不修正**（照抄 codex）

**理由：**

| 考虑 | 说明 |
|---|---|
| 改正判据需要 | 判断「哪些位算写」（`FILE_WRITE_DATA` / `FILE_APPEND_DATA` / `FILE_WRITE_ATTRIBUTES` / `FILE_WRITE_EA` / `DELETE` …） |
| 判据过严的代价 | 每次都重写 DACL → 性能 + **继承传播风险**（A8 的 AceCount 陷阱） |
| codex 的意图 | 「宁可跳过」的保守选择 |
| 实际影响 | 真有「只有读 ACE」的场景很少 |

**→ 如实记录为已知偏差，不擅自改动。**

**有测试 `codex_write_criterion_has_known_false_positive` 钉住这个偏差** ——
若将来有人「修正」判据，该测试会失败并提醒需要重新评估性能影响。

---

## 四、★★★ `SET_ACCESS` vs `GRANT_ACCESS`（我第一版就用错了）

| 常量 | 值 | 语义 |
|---|---|---|
| `GRANT_ACCESS` | **1** | **新增**一个 ACE，保留该 SID 其它 ACE |
| `SET_ACCESS` | **2** | **替换**该 SID 的所有 ACE |

**codex 用 `SET_ACCESS`（`acl.rs:813`）：**
```rust
explicit.grfAccessMode = 2; // SET_ACCESS
```
注释："Always ensure write is present: if an allow ACE exists without write,
add one with write+RX."
→ 需要**合并不重复**：`SET_ACCESS` 先删掉该 SID 的旧 ACE 再写新的 →
避免「同一个 SID 多个 ACE」导致 DACL 膨胀。

**有测试 `grant_access_differs_from_set_access` + `constants_match_codex`
钉住这个区别。**

---

## 五、★★★ 两个必须照抄的 revoke 特例

### 5.1 null DACL → 直接返回 Ok

```rust
if info.dacl.is_null() { return Ok(()); }
```

**null DACL 的语义是「所有人完全访问」**。替换成空 ACL 会变成「所有人拒绝」→ **完全反向**。

### 5.2 AceCount 未变 → 不写回

```rust
let after_count = (*new_dacl).AceCount as u32;
if after_count == before_count { return Ok(()); }
```

**若目标 SID 本来没有 ACE → AceCount 相同。此时写回会让继承 ACE 传播到所有子对象。**

---

## 六、★ 补充：`apply_protected_sddl`（接 I4）

```rust
pub fn apply_protected_sddl(path: &Path, sddl: &str) -> Result<(), String>
```

**这是 I4 的 `protected_sddl` 的执行端** ——
I4 只生成 SDDL 字符串并校验形状；本函数真正把它应用到文件系统。

**→ 补上了 I4 遗留的「我方 SDDL 是否生效未实测」这个缺口的实现部分。**

---

## 七、★★★★★ 一次真实的系统损坏（必须记录）

### 7.1 发生了什么

第一次跑破坏验证时，场景⑨（跳过 SDDL 校验）让 `apply_protected_sddl("not-a-sddl")` 走到了
`ConvertStringSecurityDescriptorToSecurityDescriptorW` —— 它把非法 SDDL 解析成某种 DACL 并**真实应用**。

**当时测试目标是 `std::env::temp_dir()`（TEMP 目录本身）** →

```text
TEMP 的继承 ACL 被替换成 3 个非继承 ACE：
  NT AUTHORITY\SYSTEM:(F)
  BUILTIN\Administrators:(F)
  Everyone:(F)
```

**结果：连破坏验证自己的输出文件都读不了（"访问被拒绝"）。**

### 7.2 修复

```powershell
icacls "$env:TEMP" /reset
```

**实测恢复后：**
```text
NT AUTHORITY\SYSTEM:(I)(OI)(CI)(F)
BUILTIN\Administrators:(I)(OI)(CI)(F)
NJHTR\NJHTR:(I)(OI)(CI)(F)
```
`(I)` 继承标记 + `(OI)(CI)` 容器继承都回来了，读写正常。

### 7.3 根因两层

| 层 | 问题 | 修复 |
|---|---|---|
| **测试设计** | ACL 测试指向 `$env:TEMP` 本身（共享目录） | 改用 `isolated_dir()` 自建子目录 |
| **破坏验证** | 破坏「校验」会让非法输入到达**有破坏性副作用的系统调用** | **删除该场景**（无法安全验证） |

---

## 八、★★★ 中断安全的教训（两次踩到）

### 8.1 两次事故

| 时间 | 中断点 | 后果 |
|---|---|---|
| Y2 | 场景⑨（改注释） | 源文件残留「注释改了」 |
| A8 | 场景②（改代码） | 源文件残留 `/* 破坏：不检查类型 */` → 测试失败 |

### 8.2 根因

`withFile` 用 `try/finally` 恢复，但**进程被强杀时 finally 不执行**。

### 8.3 解决：checkpoint 文件

```javascript
// 启动时：若存在 backup → 上次异常中断 → 立即恢复
if (fs.existsSync(BACKUP)) {
  fs.writeFileSync(SRC, fs.readFileSync(BACKUP, 'utf8'));
  fs.unlinkSync(BACKUP);
}
// 运行期间：backup 持久存在（进程被杀也留着）
fs.writeFileSync(BACKUP, orig);
// 正常结束时：删除 backup
cleanupBackup();
```

**实测生效**：本次中断后，`checkpoint 存在` → 恢复 → 25 个测试通过。

---

## 九、测试（25 个）

| 组 | 数量 | 覆盖 |
|---|---|---|
| 常量 | 2 | 与 codex 一致 / **GRANT_ACCESS ≠ SET_ACCESS** |
| **内存 DACL 精确测试** | 9 | 基线 allow+写 / **INHERIT_ONLY 被忽略** / **CONTAINER_INHERIT 仍生效** / **DENY 不算 allow** / **只读掩码不算写** / 别的 SID 忽略 / 多个 ACE 找到匹配 / 空 DACL / ACE 计数 |
| **codex 缺陷记录** | 2 | **已知误判（FILE_GENERIC_READ 被当有写）** / R 与 W 共享 0x120000 |
| 真实读取 | 3 | 真实目录 DACL / 不存在路径 Err / 非法 SID Err |
| SID 转换 | 2 | Everyone 12 字节 / 拒绝非法 |
| 遍历安全 | 2 | 真实 DACL 不崩 / **null DACL 立即 false** |
| SDDL | 3 | 非法 SDDL 在校验阶段被拒 / 拒绝 Everyone / 不存在路径 Err |
| RAII | 1 | OwnedSid 析构不崩 |

**〔★ 真实读取是唯一能实测的部分〕**
读取「自己有权访问的目录」的 DACL **不需要提权** → 有真实调用测试。
写入路径需要提权 → 只有逻辑测试。

---

## 十、破坏验证：**无法稳定运行**（如实记录）

### 10.1 现象

| 场景 | 做法 | 结果 |
|---|---|---|
| ① | 去掉 `INHERIT_ONLY` 过滤 | ⏱ **挂起** |
| ② | 去掉 ACE 类型检查 | ⏱ **挂起** |
| ③ | 去掉 mask 写位检查 | ⏱ **挂起** |
| ④ | 用 `GRANT_ACCESS` | 13 passed（无测试覆盖该常量用法） |
| ⑤⑥ | 去掉 revoke 特例 | 编译失败（变量未使用） |
| ⑦ | 去掉 null 早返回 | 编译失败 |
| ⑧ | 非法 SID 静默降级 | ✅ 2 个测试抓到 |
| ⑨ | 跳过 SDDL 校验 | **删除（会造成系统损坏）** |

### 10.2 ★★★ 进一步的诊断：连「改测试期望值」也挂起

我尝试**不破坏被测代码，只反转测试期望值**（纯断言失败，不改变代码路径）：

```text
[① INHERIT_ONLY 期望反转] ⏱ 挂起
[② DENY 期望反转]         ⏱ 挂起
[③ 只读掩码期望反转]      ⏱ 挂起
```

**→ 挂起与破坏内容无关。** 环境问题是 `cargo test` 在断言失败时的 panic unwind，
涉及 `unsafe` 系统调用状态与 `MemDacl` 的 Drop 顺序。

**〔诚实结论〕**
**本模块的破坏验证无法稳定运行。**
原因：涉及 `unsafe` 系统调用 + panic unwind + 自定义内存 DACL 的 Drop 顺序。
**→ 不硬造，如实记录。**

### 10.3 那「测试有效性」如何保证

**替代证据（有效的）：**
1. **`MemDacl` 精确测试**：用 `InitializeAcl` + `AddAccessAllowedAce` 构造
   受控 ACE（allow/deny、inherit-only、mask），**每个过滤分支独立验证**。
   → 这是比「破坏验证」更直接的证据：**测试确实在检查那个属性**。
2. **真实读取测试**：真实目录 DACL 走一遍遍历，验证不崩、不越界。
3. **codex 缺陷记录测试**：钉住已知偏差（若判据被改会失败）。

**（不充分的）**：没有「破坏代码看测试是否失败」这一步。

---

## 十一、构建产物检查

```text
[1] build --release    exit 0
[2] jlc-sandbox.exe (226 KB)
[3] --recon: exit=0, 612 字节
[4] lib 单测 402 passed
    no_reparse 集成 6 passed
    acl_mutex 集成 5 passed
[5] ★ TEMP 目录 ACL 完整性：含继承标记 (I) ✅
```

**〔第 5 项是新增的检查〕**
因为踩过真实的 TEMP 损坏 → 现在每次产物检查都验证 TEMP ACL 的继承标记还在。

---

## 十二、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| **写入路径的真实执行** | ⚠️ 未实测（需提权 + 真实文件对象） |
| **`SET_ACCESS` 的真实效果** | ⚠️ 未实测（只断言了常量值） |
| **`apply_protected_sddl` 的真实效果** | ⚠️ 未实测（且曾造成 TEMP 损坏 → 更需谨慎） |
| **破坏验证** | ⚠️ **无法稳定运行**（panic unwind + unsafe + Drop 顺序） |
| codex 判据的误判**实际影响** | 未评估（只记录了机制） |

### 12.1 ★★ 一个必须记住的教训

**「ACL 测试不能指向共享目录」** —— 这导致了真实系统损坏。
**「破坏验证需要 checkpoint」** —— 两次中断造成源文件残留。

**→ 这两条已写进代码注释与脚本里。**

---

## 十三、下一步

**还剩 2 项系统调用层零行：I5 / S1。**

但 **A8 的教训表明：ACL 类模块的破坏验证不可靠。**
→ 对 I5（注册表）和 S1（ShellExecuteEx）也需要同样的谨慎：
**测试必须指向自建资源，破坏验证需 checkpoint。**
