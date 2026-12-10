# 映像验证接入 spawn（第 75 项）

**日期**：阶段二第 75 项
**来源缺口**：`ImageName-verify` 的**接线部分**（第 74 项实现函数但未接入）
**源码依据**：
- 我方 `setup_helper.rs`（第 74 项的 `verify_process_image` / `gate_process_image`）
- codex `app_package.rs:109-141`（`verify_registered_core_runner` 在启动流程里调用）

---

## 一、★★★★★ 接入点：`spawn` 里「拿到句柄后、存进 `self` 前」

```
spawn:
  ① 哈希门禁（启动前）           ← 第 73 项
  ② spawn_helper -> 得到 h
  ③ let (process, thread, pid) = h.into_parts();
  ④ ★★★★★ 映像门禁（启动后）    ← 本项
  ⑤ 加入 Job
  ⑥ self.process = Some(process)
```

### 1.1 ★★★★★ 为什么必须是这个位置

| 位置 | 问题 |
|---|---|
| **更早**（①之前） | **没有进程句柄** → 查不了映像 |
| **更晚**（⑥之后） | 进程已连管道 / 已开始工作 → **来不及阻止** |
| **④ 此处** | **唯一能「启动后立刻验证、失败立刻杀掉」的点** |

### 1.2 ★★★★ 验证失败时**必须终止进程**

**〔★★★★★ 只返回 `Err` 不管进程会怎样〕**
留下一个**已启动、未验证**的进程 →
它可能正在连管道 / 已经干活了 → **比不启动更糟**。

**〔★★★ 所以〕**
```rust
if let Err(e) = image_check {
    unsafe { let _ = TerminateProcess(h, 1); }   // ★ 先杀
    drop(process);                                // ★ 关句柄
    drop(thread);
    return Err(format!("★★★★★ 映像验证失败 —— 已终止该进程: {e}"));
}
```

**〔★★★★ 为什么不先把句柄存进 `self` 再杀〕**
若存了 → 调用方以为「spawn 成功」→ 后续可能继续走连接流程 →
**必须让 `self` 保持「没有进程」的状态**。

---

## 二、★★★★★ 两个门禁的分工（缺一不可）

| 门禁 | 时机 | 验证对象 | 防什么 |
|---|---|---|---|
| **`gate_helper_launch`** | **启动前** | 磁盘文件哈希 | **换成不同内容的文件** |
| **`gate_process_image`** | **启动后** | 运行中的进程映像 | **用别的路径冒充** / **TOCTOU** / **符号链接** |

**〔★★★★★ 若只有哈希〕** 用别的路径冒充 → 哈希通过 → **冒充成功**。
**〔★★★★★ 若只有映像〕** 换成不同内容的同名文件 → 映像通过 → **恶意内容执行**。
**→ 缺一不可。**

---

## 三、★★★★ 为什么两个门禁**共用一个开关**

```rust
if self.enforce_hash_gate {
    // ★ 哈希门禁（启动前）
    gate_helper_launch(...)?;
}
...
if self.enforce_hash_gate {          // ← ★ 同一个开关
    // ★ 映像门禁（启动后）
    gate_process_image(...)?;
}
```

**〔★★★★ 若分成两个开关〕**
用户可能只关了一个 →
**留下一个「只验哈希不验映像」的漏洞** →
**冒充攻击仍然可行**。

**〔★★★★★ → 一个开关控制全部验证步骤。〕**

---

## 四、测试（1115 个，新增 3 个）

| 测试 | 覆盖 |
|---|---|
| **`spawn_image_gate_shares_the_hash_gate_switch`** | ★★★★★ **两个门禁共用开关** |
| **★★★★★ `spawn_shuts_down_process_when_image_check_fails`** | **失败后进程真的退出** |
| `image_gate_and_hash_gate_are_both_required` | 两个门禁都存在（源码断言） |

### 4.1 ★★★★★ 最关键的测试：失败后进程真的退出

```rust
// 起 cmd.exe /c timeout /t 10
let wrong = Path::new("C:\\definitely-not-cmd.exe");
let gate = gate_process_image(pi.hProcess, wrong);
assert!(gate.is_err(), "★★★★★ 错误路径必须被门禁拒绝");

// ★ 模拟 spawn 的处置：失败 -> 杀进程
unsafe { TerminateProcess(pi.hProcess, 1); }

// ★★★★ 验证进程真的退出（否则「杀了」只是声称）
let w = unsafe { WaitForSingleObject(pi.hProcess, 3000) };
assert_eq!(w, WAIT_OBJECT_0,
    "★★★★★ 验证失败后进程必须真的退出（不能只是返回 Err）");
```

**〔★★★★ 关键判据：`WaitForSingleObject` 返回 `WAIT_OBJECT_0` —— 证明真的退出了，不是「声称杀了」。〕**

---

## 五、★★★★★ 一个测试设计上的诚实说明

**〔本想测「`spawn` 里映像验证失败 → 进程被杀」的完整路径〕**

**〔★★★★ 但走不通〕**
本构建**未注入** `JLC_HELPER_SHA256` → `UNPINNED` →
**哈希门禁会先拒绝** → **走不到映像验证**。

**〔★★★ 所以本测试改为〕**
用 `gate_process_image` 直接对真实进程 + 错误期望路径 → 必然失败 →
再**手动模拟 `spawn` 的处置顺序**（杀进程 + 等待退出）→
**验证「处置逻辑本身正确」。**

**〔★★★★ 这不是「偷懒」——是环境限制下的最佳可测形式，如实标注。〕**

---

## 六、破坏验证（`break-test-imgwire.cjs`）

| # | 破坏 | 预期 |
|---|---|---|
| **①** | **映像门禁从不调用** | 捕获 |
| **②** | **失败后不杀进程** | 捕获 |
| **③** | **映像门禁开关取反** | 捕获 |
| **④** | **哈希门禁被移除** | 捕获 |
| ⑤ | 只改注释 | 不误报 |

---

## 七、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| **★★★ 端到端（注入哈希 + 完整启动）未实测** | ⚠️ 需打包产物 + 明文密码 |
| **★★ 沙箱账户下的映像查询未测** | ⚠️ `QueryFullProcessImageNameW` 对**跨用户进程**可能需要额外权限 |
| **★★ 20 个既有测试的资源泄漏** | ⚠️ `jlc-u1`(12) / `jlc-s4`(5) / `jlc-h1`(2) / `jlc-i4`(1) |

### 7.1 ★★★★★ 如实标注：**跨用户映像查询未实测**

**〔★★★★ 风险〕**
`QueryFullProcessImageNameW` 需要 `PROCESS_QUERY_INFORMATION`（或 `LIMITED`）权限 →
helper 是**沙箱账户**的进程，由 `NJHTR` 启动 →
**`NJHTR` 能否查询该进程的映像？**

**〔★★ 通常可以〕** 因为 `NJHTR` 是**创建者**（有句柄）→ 句柄自带权限，
不需要额外 `OpenProcess`。

**〔★★★★ 但这是推断，不是实测 —— 必须标注。〕**

---

## 八、下一步

| 优先级 | 项 |
|---|---|
| **高** | **修 20 个既有测试的资源泄漏**（`test-temp-leaks`） |
| 中 | 跨用户映像查询实测（需沙箱账户密码） |

**→ 下一步：修 20 个资源泄漏 —— 这是最后一个**不需要额外环境**的可修项。**
