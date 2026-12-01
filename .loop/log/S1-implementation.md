# S1 实现日志：提权 helper 查找与单飞编排

**日期**：阶段二第 14 项（第 1 层第 6 项）
**设计文档**：`.loop/fusion/design/S1.md`
**源码依据**：codex `setup.rs`
- `setup.rs:891`（`find_setup_exe`）
- `setup.rs:108`（`SetupFlight`）
- `setup.rs:149`（`run_setup_singleflight`）

---

## 一、★★★★★ 本项最重要的加固：不走 PATH 兜底

### 1.1 codex 的源码（逐行）

```rust
fn find_setup_exe() -> PathBuf {
    if let Ok(exe) = std::env::current_exe()
        && let Some(setup_exe) = find_setup_exe_for_current_exe(&exe)
    { return setup_exe; }
    PathBuf::from(SETUP_EXE_FILENAME)      // ← 裸文件名 → PATH 解析！
}
```

### 1.2 风险链条

```text
① 同目录找不到 helper（部署不完整 / 被删）
② 回退到裸文件名 "CodexSandboxSetup.exe"
③ ShellExecuteExW(runas, 裸文件名) → 按 **PATH** 解析
④ PATH 里若有恶意同名文件 → **以管理员权限执行任意程序**
```

**→ 这是「提权执行任意代码」的风险，不是理论问题。**

### 1.3 我方处置：**用签名禁止 PATH 兜底**

```rust
pub fn find_helper_in_dir(dir: &Path) -> HelperLookup   // 只接受目录
```

**〔为什么这个签名本身就是防护〕**
调用方必须提供一个**具体目录**，函数不会退化到「裸文件名」。
**→ 用类型/签名防止误用（比运行时检查更可靠）。**

`find_helper_for_exe` 是唯一入口，找不到就**明确报错**：
> 提权 helper 未找到：…（应随主程序一起分发）。
> 为避免 PATH 劫持导致提权执行任意程序，我们**不从 PATH 查找**。

**有测试 `find_for_exe_errors_when_not_bundled` 断言错误信息含「不从 PATH 查找」。**

---

## 二、★★★ 目录可信度：评估而非拒绝（软性加固）

**〔问题〕**
若主 exe 在 `%LOCALAPPDATA%`（Electron 常见），攻击者可替换 helper
→ 下次 UAC 提权执行恶意代码。
**codex 完全不检查目录是否可被篡改。**

**〔但强制「必须不可写目录」会拒绝正常工作〕**

**〔折中〕不拒绝，只标注：**
```rust
pub enum LocationTrust {
    Trusted,                          // Program Files 等
    UserWritable { reason },          // %LOCALAPPDATA% 等 → 需要 UAC 提示
    Unknown { reason },               // 未知 → 也提示
}
```

**〔诚实标注：这是启发式，不是权限检查〕**
真正的判据是「该目录 ACL 是否允许普通用户写」—— 那需要 `GetNamedSecurityInfoW`（A8 的领域）。

---

## 三、★★★ 单飞的**真实语义边界**（本轮最重要的实测发现）

### 3.1 四版时序测试全部失败

| 版本 | 做法 | 结果 |
|---|---|---|
| v1 | 直接 spawn 8 线程 | 偶发 counter > 1 |
| v2 | `Barrier(8)` 同时进入 | 稳定 > 1 |
| v3 | Barrier + leader 等 `entered==8` | 仍 > 1 |
| v4 | 放宽到 `<=2` | **实际执行 8 次**（完全没合并） |

### 3.2 最终定位的语义边界

**本函数保证：**「**已经在 flight 上等待**的调用共享 leader 的结果」。

**本函数不保证：**「同时**发起**的 N 个调用只执行一次」。

**〔机制原因〕**
leader 完成后**立即删除 flight**（照 codex 的设计）。
其它线程即使同时发起，也可能还在等 `flights.lock()` 或尚未执行 `map.get()`
→ leader 删除后它们看到空 map → **各自成为新 leader**。

**〔这对调用方意味着什么〕**
`run` 必须是**幂等**的。我们的 setup 是幂等的（建组/建账号/授 ACL 都接受「已存在」）
→ 重复执行只是浪费一点时间，不会破坏。

**〔若要「只执行一次」〕**
需要「结果缓存一段时间的 TTL」—— 那是**另一套机制**，不在本函数范围。

**〔为什么不改成「永不删除」〕**
map 会无限增长（每个不同 payload 一个条目）。
codex 选择「立即删除 + 要求幂等」，我方照抄。

**→ 这个边界已写进 `run_setup_singleflight` 的 API 文档。**

---

## 四、★★ follower 超时（我方加的，codex 没有）

```rust
if !is_leader {
    return flight.wait_timeout(timeout);   // ★ codex 是 flight.wait() 无限等
}
```

**〔为什么必须有〕**
实测（`probe_shellexecute`）：UAC 弹窗会阻塞调用线程 90 秒以上。
若用户**永不点击** → leader 永久阻塞 → follower 永久阻塞 → **整个进程挂死**。

**〔超时后的语义〕**
返回 Err（**不假装成功**）。调用方可以决定重试或报告「安装超时」。

---

## 五、★★ 单飞照抄的四个设计点

1. **key 由调用方提供**（codex 用 payload base64）
2. **follower 等同一 Result** —— 不重复执行
3. **`Arc::ptr_eq` 才删** —— 防止删掉后来者替换的 flight
4. **锁中毒继续** —— 一个线程 panic 不该让后续全部失败

---

## 六、★★★ `clear_setup_flights` 的死锁教训

**第一版：**
```rust
if let Ok(mut m) = f.lock() { m.clear(); }   // ← 毒了就静默跳过
```

**〔问题〕**
若之前某测试 panic 导致 Mutex **中毒** → `lock()` 返回 `Err`
→ **静默不清空** → map 里残留旧 flight → 后续测试的新 leader 变成 follower → **死锁**。

**〔修正〕** 与 `run_setup_singleflight` 一致的 poison-tolerant 策略。

---

## 七、测试（27 个）

| 组 | 数量 | 覆盖 |
|---|---|---|
| 常量 | 2 | `jlc-` 前缀且不含 codex / `ERROR_CANCELLED=1223` |
| **查找** | 6 | 空目录 / 找到 / **不兜底 PATH** / 找到 bundled / **拒绝同名目录** / 无父目录 |
| 目录可信度 | 5 | LOCALAPPDATA / Program Files / Temp / Unknown / 大小写不敏感 / Trusted 无提示 |
| 单飞 | 4 | 传播错误 / 顺序各执行一次 / 不同 key 独立执行 / **完成后不残留** |
| 超时 | 3 | **pending 超时返回 Err** / 已完成立即返回 / 传播已完成错误 |
| UAC 判定 | 6 | 成功 / **取消优先** / helper 失败 / 启动失败 / 无退出码 / 负退出码 |

---

## 八、破坏验证（`break-test-s1.cjs`）

**6 个断言失败 + 1 个已知覆盖缺口 + 无害改动通过 + 文件完整性通过**

| # | 破坏 | 结果 |
|---|---|---|
| ① | **PATH 兜底（照 codex）** | ✅ 2 个测试 |
| **②** | **follower 忽略超时** | ❌ **已知覆盖缺口**（见 §8.1） |
| ③ | 用 `exists` 而非 `is_file` | ✅ |
| ④ | UAC 取消不优先 | ✅ 2 个测试 |
| ⑤ | 用户可写目录当成可信 | ✅ 2 个测试 |
| ⑥ | `wait_timeout` 忽略超时（返回 Ok） | ✅ |
| ⑦ | 完成后不删 flight | ✅ |
| ⑧ | 只改注释 | ✅ 不误报 |

### 8.1 ★★★ 场景②：如实记录的测试覆盖缺口

**破坏方式**：把 follower 分支改成 `return Ok(())`（忽略超时）。
**结果**：**27 个测试全部通过** → 抓不到。

**〔缺口本质〕**
没有任何测试**经过 follower 分支的超时路径**：
- `singleflight_follower_times_out` 直接测 `SetupFlight::wait_timeout`
  （稳定，但绕过了 `run_setup_singleflight` 的 follower 分支）
- `singleflight_propagates_error_to_followers` 走的是「结果**已完成**」路径

**〔为什么时序测试全部失败〕** 见 §3.1 的四版尝试。

**〔诚实结论〕**
代码本身是对的（follower 分支明确调用 `wait_timeout(timeout)`），
但**该路径缺乏回归保护**。
**→ 不硬造不可靠的测试，也不谎称已覆盖。**

---

## 九、构建产物检查

```text
[1] build --release    exit 0
[2] jlc-sandbox.exe (226 KB)
[3] --recon: exit=0, 612 字节
[4] lib 单测 315 passed
    no_reparse 集成 6 passed
    acl_mutex 集成 5 passed
```

---

## 十、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| **`ShellExecuteExW(runas)` 的真实调用** | ⚠️ **未执行** —— 本项只实现了查找与编排，未写启动代码 |
| **`SEE_MASK_NOASYNC` 是否必需** | ⚠️ 设计阶段就标为 INCONCLUSIVE |
| UAC 弹窗的真实交互 | 实测过会阻塞（probe_shellexecute），但「用户点击后」的路径未测 |
| helper 的签名校验 | 未实现（无在线证书链） |
| **follower 分支的超时路径** | ⚠️ **无回归测试保护**（§8.1） |

### 10.1 ★ 本项的实现范围（诚实说明）

**已实现：**
- helper 查找（**不兜底 PATH**）
- 目录可信度评估（启发式）
- 单飞编排（含超时）
- UAC 结果判定

**未实现：**
- **`ShellExecuteExW` 的实际调用**（启动 helper）
- 提权后的握手协议
- helper 的错误报告读取（codex 的 `setup_error.json`）

**→ 不能声称 S1「已可用」。只能说「查找与编排逻辑已实现并测试，启动未实现」。**
