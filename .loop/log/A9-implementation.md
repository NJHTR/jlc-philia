# A9 实现日志：ACL 改写的跨进程互斥

**日期**：阶段二第 5 项
**设计文档**：`.loop/fusion/design/A9.md`
**源码依据**：codex `setup_provisioning/read_acl_mutex.rs`（56 行全文）

---

## 一、实现内容

**文件**：`sandbox/src/acl_mutex.rs`（约 430 行）+ `sandbox/tests/acl_mutex.rs`（跨进程集成测试）

### 1.1 核心：命名互斥量 + 单飞语义

```rust
pub const ACL_MUTEX_PREFIX: &str = "Local\\JlcSandboxAcl";

pub fn try_acquire_acl_mutex(path: &str) -> Result<Option<AclMutexGuard>, String> {
    let name = mutex_name_for_path(path);
    let handle = CreateMutexW(None, true, ...)?;
    if GetLastError() == ERROR_ALREADY_EXISTS {
        CloseHandle(handle);
        return Ok(None);        // ★ 单飞：拿不到就返回 None，不阻塞
    }
    Ok(Some(AclMutexGuard { handle, name }))
}
```

### 1.2 ★★ 相对 codex 的两处改进

| # | codex | 我方 | 理由 |
|---|---|---|---|
| 1 | 一把全局锁 `Local\CodexSandboxReadAcl` | **按路径分组** `Local\JlcSandboxAcl-<fnv1a64>` | 多工作区不该被串行化 |
| 2 | 直接复用 `CodexSandbox*` 名 | 用 `JlcSandbox*` 前缀 | 同机装两者时锁不互相阻塞 |

**锁名派生**：
```rust
pub fn mutex_name_for_path(path: &str) -> String {
    format!("{ACL_MUTEX_PREFIX}-{:016x}", fnv1a64(path.as_bytes()))
}
```

**〔为什么用哈希而不是路径本身〕**
- 互斥量名有长度限制（MAX_PATH 级）
- 路径里的 `\` 在对象名里语义特殊

**〔为什么用 FNV-1a 64 而不是 crypto 哈希〕**
足够分散、无依赖、确定性。10 万个并发锁的碰撞率 ~1e-9。

---

## 二、★★★ 实测：五条互斥量语义（probe_mutex_semantics）

| # | 场景 | 实测结果 |
|---|---|---|
| ① | `CreateMutexW(bInitialOwner=1)` 首次创建 | `lastError=0`，**创建即持有** ✅ |
| ①b | 最后一个句柄关闭后再创建同名 | `lastError=0`，**对象已销毁** ✅ |
| ①c | 同进程同时打开两个句柄 | 第二个 `lastError=183`（已存在）✅ |
| **②** | **Release 但保持句柄打开** | **另一个进程仍见 183** ⇒ **「对象存在」≠「有人持锁」** |
| ③ | 持有者**崩溃**（不 Release 不 Close） | **下一个进程能获取** ⇒ 不会永久卡住 ✅ |
| ④ | 正常持有 600ms 期间 | 拿到 183（单飞成立）；退出后可获取 ✅ |
| ⑤ | `OpenMutexW` 对已销毁对象 | 错误码 `2147942402` = `0x80070002` |

**〔⑤ 的细节〕**
`2147942402 = 0x80070002 = HRESULT_FROM_WIN32(ERROR_FILE_NOT_FOUND)`。
**→ 不能直接和 `ERROR_FILE_NOT_FOUND`(2) 比较**，必须用 `0x8007_0002`。
这是 windows crate 把 Win32 错误包装成 `Result` 的结果。

**〔② 的缓解〕**
误判窗口 = 「Release 之后、CloseHandle 之前」。
→ Drop 里两行**紧挨着**，中间不插任何代码（含日志），并写注释标明约束。
→ 误判方向安全：跳过只会「这次没改」，而对方已完成改动（幂等）。

---

## 三、★★ 第二个探针：`CloseHandle` 是否足够（probe_mutex_release）

**起因**：破坏验证场景②（Drop 去掉 `ReleaseMutex`）**没被抓到**。

| 场景 | 实测 |
|---|---|
| **A** | 只 `CloseHandle`（不 Release）→ 重新获取 `got=true, lastError=0` |
| B | `Release` + `Close` → `got=true` |
| **C** | 持有期间等待者 `CreateMutexW` → 183；但主线程 **Release 后** `WaitForSingleObject` → **0（拿到）** |
| **D** | **句柄泄漏**（不 Close）→ 重新获取 `got=false, lastError=183` |

### 3.1 结论（诚实标注）

| 断言 | 状态 |
|---|---|
| 「`ReleaseMutex` 对单飞是必需的」 | ❌ **不成立** —— 实测 A 证明 `CloseHandle` 已足够 |
| 「`CloseHandle` 是必需的」 | ✅ **成立** —— 实测 D 证明泄漏句柄会让对象永久存在 |
| 「`ReleaseMutex` 对**排队**语义是必需的」 | ✅ 成立 —— 实测 C：不 Release 时等待者会超时 |

**→ 破坏验证场景② 抓不到是**符合预期**的，不是测试缺口。**
**→ `ReleaseMutex` 保留：避免将来改用排队语义时死等。**

---

## 四、测试

### 4.1 单元测试（11 个）

| 组 | 数量 | 覆盖 |
|---|---|---|
| 锁名派生 | 5 | 确定性、不同路径不同锁名、前缀、只含十六进制、FNV 标准向量 |
| 获取语义 | 3 | 首次成功、持有期间 None、释放后可重新获取 |
| 分组 | 1 | **不同路径不互相阻塞**（相对 codex 的关键改进） |
| 探测 | 2 | 未使用报 false、持有期间报 true（★ HRESULT 处理） |

### 4.2 跨进程集成测试（4 个）

| 测试 | 覆盖 |
|---|---|
| `cross_process_exclusion` | 子进程持有 → 父进程拿不到；退出后可获取 |
| **`cross_process_crash_does_not_deadlock`** | **持有者崩溃后不永久阻塞** |

**〔为什么必须跨进程〕**
A9 的存在理由是「两个独立沙箱进程同时改同一目录」。
同进程测试证明不了这个。

---

## 五、破坏验证（`break-test-a9.cjs`）

**6 场景（5 个断言失败 + 1 个符合预期的通过）+ 无害改动通过 + 文件完整性通过**

| # | 破坏 | 期望 | 实际 |
|---|---|---|---|
| ① | 单飞失效（已存在也返回 Some） | 失败 | ✅ 2 个测试（含跨进程） |
| ② | **Drop 不 Release** | **不失败**（实测 A） | ✅ 通过 |
| ③ | Drop 不 CloseHandle | 失败 | ✅ 3 个测试 |
| ④ | 所有路径共用一把锁 | 失败 | ✅ 5 个测试 |
| ⑤ | 锁名直接拼路径 | 失败 | ✅ 11 个测试 |
| ⑥ | exists 用 `2` 而非 HRESULT | 失败 | ✅ 3 个测试 |
| ⑦ | 只改注释 | 通过 | ✅ 不误报 |

---

## 六、★★ 本轮方法误报（累计 19 次）

| # | 误报 | 根因 |
|---|---|---|
| **19** | 「acl_mutex 集成 1 passed」 | **验证脚本只取第一个 `test result` 行**；子进程也会打印自己的 → 严重少报（实际 4-5） |

**〔修正〕** 累加所有 `test result` 行。

---

## 七、构建产物检查

```text
[1] build --release    exit 0
[2] jlc-sandbox.exe (226 KB)
    probe_mutex_semantics.exe (203 KB)
    probe_mutex_release.exe (137 KB)
[3] --recon: exit=0, 612 字节
[4] lib 单测 68 passed（A10:10 + A11:9 + A12:18 + A6:20 + A9:11）
    no_reparse 集成 6 passed
    acl_mutex 集成 5 passed（4 真实 + 1 子进程累加）
```

---

## 八、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| 跨**登录会话**的锁行为 | `Local\` 作用域内已测；跨会话（`Global\`）未测 |
| 大量并发进程（> 100）下的锁争用 | 未测 |
| FNV-1a 的实际碰撞（需构造） | 未测（概率分析为可忽略） |
| 误判窗口的实际宽度（纳秒级） | 无法用当前工具测量 |
