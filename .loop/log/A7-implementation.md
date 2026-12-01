# A7 实现日志：deny-read ACE 的跨运行持久状态

**日期**：阶段二第 11 项（第 1 层第 3 项）
**设计文档**：`.loop/fusion/design/A7.md`
**源码依据**：`codex-rs/windows-sandbox-rs/src/deny_read_state.rs`（**167 行全文**）

---

## 一、为什么需要这一层

**codex 源码注释（`deny_read_state.rs:36-41`）直接说明了问题：**

> "Workspace-write and elevated sandbox sessions intentionally leave ACLs in
> place after a command exits, because descendants may outlive the launcher.
> That makes the ACL set stateful across runs. Persist the paths applied for
> each SID, apply the new desired set first, and only then revoke stale paths
> from the same SID so profile changes do not leave old deny-read ACEs behind."

**若不持久化路径集合：**
- 上次禁读了 `C:\ws\.env`，这次策略不再包含它 → **旧 ACE 永远留下**
- 用户改了 `denyRead` 配置 → 旧限制不消失 → **「配置不生效」**

---

## 二、★★★ 三条关键语义（照 codex）

### 2.1 顺序：先应用新的，再撤销旧的

**源码：** `apply_deny_read_acls(desired_paths, psid)` **在** `revoke_ace` 循环**之前**。

**〔为什么顺序很重要〕**
若先撤销再应用：

```text
中间态 = 「旧的不限制 + 新的还没加」→ 完全不限制
窗口期内（几十毫秒）文件可读
```

**先应用让中间态是「旧的 + 新的」（超集）→ 过度限制但安全。**

**有测试 `sync_applies_then_revokes` 直接断言调用序列的索引顺序。**

### 2.2 ★★★ 状态损坏时**不撤销**

**源码注释：**
> "Malformed bookkeeping is rebuilt after applying current denies.
> **Unknown historical restrictions cannot safely be revoked and remain in place.**"

**为什么**：状态损坏 → 不知道上次授了哪些 → 若撤销 parse 到的残余，
可能撤销了**当前策略仍需要**的路径 → 行为错乱。
**→ 不撤销：残留但安全。**

### 2.3 用 `lexical_path_key` 比较，不用 `PathBuf ==`

**若不归一化：**
- `C:\ws\.env` 与 `c:\WS\.env` 判不同 → 每次运行都「加一个、撤一个」→ **抖动**
- `C:\ws\a\..\.env` 与 `C:\ws\.env` 判不同 → 同样抖动

**归一化做什么**：反斜杠统一、小写化、折叠 `.` 与 `..`、去尾部分隔符。

**不做什么（重要）**：**不**解析 junction/symlink、**不**调 `GetFullPathName`
（都有 TOCTOU 与时序依赖）。→ **纯词法、确定性、零 IO。**

---

## 三、★★★ 我方相对 codex 的四项改进

| # | codex | 我方 | 理由 |
|---|---|---|---|
| 1 | `let _ = revoke_ace(...)` **静默忽略** | 记进 `revoke_failures`，不阻断 | 撤销失败 = 旧 ACE 还在 = **策略没生效但用户不知道** |
| 2 | 非原子写（open + write + set_len） | **临时文件 + 重命名**（同卷原子） | 写一半崩溃 → 半个 JSON → 下次判畸形 → 丢历史 |
| 3 | 解析失败即丢弃全部 | **尽力恢复 `principals`** | 救出的路径仍可清理；避免「一次损坏 = 永久残留」 |
| 4 | 物化不存在路径（`create_dir_all`） | **不物化**，记为失败 | 物化会产生大量空目录；`C:\ws\.env` 物化成目录会让用户无法创建同名文件 |

### 3.1 ★★★ 第 3 项（尽力恢复）是本轮最重要的改进

**问题链条：**
```text
状态文件因某字段类型错误解析失败（如 version 变成字符串）
→ codex 丢弃全部 principals
→ 那些 deny-read ACE 仍在文件系统上
→ 状态里看不到它们
→ 永远无法撤销 → 永久残留 → 「配置改了但还禁读」
```

**我方的 `recover_principals`：**
- 支持两种形状：codex 的数组形式 + 我方的对象形式
- 救出能解析的路径
- **本次不撤销**（保守，照 codex 语义）
- **写回状态** → 下次运行能正常撤销

**两个测试钉住这个链条：**
1. `malformed_with_recoverable_paths_does_not_revoke_but_preserves_them`
2. `recovered_paths_can_be_revoked_on_next_run`

---

## 四、★★★ 破坏验证暴露的两个真实测试缺口（都已补）

### 4.1 场景②：畸形时撤销的守卫**不可观测**

**现象**：把 `if !malformed_rebuilt` 改成 `if true`，测试仍全过。

**〔根因〕**
原测试写 `"{ 这不是合法 JSON }"` → 完全不可解析 →
`load_state` 返回 `default()` → `previous_paths` **空** →
撤销循环遍历空列表 → **守卫根本无关紧要**。

**〔修正〕**
构造「**部分可恢复的畸形**」：`version` 是字符串（主结构解析失败），
但 `principals` 里的路径是合法数组 → `previous_paths` **非空**。

**→ 此时守卫才可观测。补完立即抓到。**

### 4.2 场景⑦：原子写**无法区分**

**现象**：改成非原子写（直接 `write(path)`），`save_is_atomic_no_tmp_left` 仍通过。

**〔根因〕**
该测试只断言「成功路径不留 `tmp`」。
非原子写**从不创建 `tmp`** → 断言永远通过。

**〔修正〕**
新增 `save_does_not_clobber_target_when_staging_fails`：
把 `tmp` 路径占成**目录** → 写 `tmp` 必失败 →
原子写：失败在 rename 之前 → **目标文件保持旧内容**
非原子写：直接写目标 → **目标文件被覆盖**
→ 断言「目标文件内容不变」。

**→ 补完立即抓到。**

**〔这两个缺口的共性〕**
测试构造的**输入不足以暴露缺陷** —— 都是「在正常路径上验证」而非「在失败路径上验证」。

---

## 五、测试（39 个）

| 组 | 数量 | 覆盖 |
|---|---|---|
| 词法键 | 7 | 小写化 / 正斜杠 / 折叠 `.` / 折叠 `..` / 去尾分隔符 / 不同路径不同 / **不越过盘符根** |
| 差异计算 | 6 | 全新 / 全陈旧 / 保留 / 混合 / **词法键非原始字节** / 重复项 / 确定性 |
| 同步顺序 | 3 | **★ 先应用后撤销（索引断言）** / 保留未变 / 大小写不敏感 |
| 畸形状态 | 4 | **不撤销** / **救出并保留** / **下次可撤销** / recover 两种形状 / 全垃圾返回空 |
| 状态内容 | 5 | 空集合删条目 / sid+时间戳 / 版本 / 多 principal 独立 / 去重 |
| 失败记录 | 3 | **应用失败记录** / **撤销失败记录** / **不物化不存在路径** |
| 原子写 | 4 | 建父目录 / 无 tmp 残留 / **失败时目标不变** / 覆盖 |
| 其它 | 7 | 状态路径 / outcome 语义 / 空文件畸形 / 不存在非畸形 |

---

## 六、破坏验证（`break-test-a7.cjs`）

**8 场景全部断言失败 + 无害改动通过 + 文件完整性通过**

| # | 破坏 | 抓到者 |
|---|---|---|
| ① | **顺序反转（先撤销）** | `sync_applies_then_revokes` |
| ② | **畸形时也撤销** | 2 个测试（补测试后） |
| ③ | 不用 lexical key | 2 个测试 |
| ④ | 空集合不删条目 | `empty_applied_removes_principal_entry` |
| ⑤ | 撤销失败静默（照 codex） | `revoke_failure_is_recorded_not_silently_ignored` |
| ⑥ | 不存在路径计入 applied | `missing_path_is_recorded_and_not_applied` |
| ⑦ | **非原子写** | `save_does_not_clobber_target_when_staging_fails`（补测试后） |
| ⑧ | 词法键不小写 | 6 个测试 |
| ⑨ | 只改注释 | ✅ 不误报 |

### 6.1 ★ 破坏脚本自身的两处 bug（已修）

| # | 问题 | 修正 |
|---|---|---|
| ① | 交换两块 → `applied_keys` 未定义 → **编译失败** | 改成「在应用循环前插入一个撤销预循环」（可编译） |
| 环境 | cargo 偶发 `failed to load bitcode` / 输出为空 → `0/0` | 加 `runTestsOnce` + 重试；新增 `suspect_empty` 分类 |

---

## 七、构建产物检查

```text
[1] build --release    exit 0
[2] jlc-sandbox.exe (226 KB)
[3] --recon: exit=0, 612 字节
[4] lib 单测 232 passed
    no_reparse 集成 6 passed
    acl_mutex 集成 5 passed
```

---

## 八、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| **真实 `SetNamedSecurityInfoW` 调用** | ⚠️ **未执行** —— `AclOps` 是 trait，测试全用 mock |
| codex 的 2 秒稳定窗口 | 我方**未实现**（用简单读 + 原子写代替）—— 并发写入者场景未测 |
| codex 的 `FILE_FLAG_OPEN_REPARSE_POINT` + `validate_state_file` | 我方**未在本模块做**（A10 已有该能力，但这里没组合） |
| 多进程并发同步同一 principal | 未测（有 A9 的路径互斥可用，但未接线） |
| 状态文件的 SDDL 保护 | 未做（应复用 I4 的 `protected_sddl`）—— 目前状态文件继承父目录 ACL |

### 8.1 ★ 三个需要后续补齐的真实缺口

1. **状态文件未加保护 ACL** —— 应像 marker 一样用 `D:P` + 只授 SYSTEM/BA/真实用户
2. **未用 A10 的 no-reparse 打开** —— codex 明确拒绝 reparse point 与多链接（防硬链接别名攻击）
3. **未接 A9 的路径互斥** —— 多进程同时同步会互相覆盖状态文件

**→ 这三项都不是「设计遗漏」，而是**实现顺序**导致的：A10/A9 已实现但还没在这里接线。
→ 应在 A8（grant 生命周期）完成后统一接线，因为 A8 是 ACL 操作的落地点。**
