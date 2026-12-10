# G4-wire 接线日志（第 73 项）

**日期**：阶段二第 73 项
**来源缺口**：**`G4-wire`** —— 「哈希未注入（`expected_helper_sha256` 返回 `UNPINNED`）+ `gate_helper_launch` 生产调用方为 0」
**源码依据**：
- 我方 `setup_helper.rs:551-563`（`expected_helper_sha256` 占位符）
- 我方 `setup_helper.rs:698-709`（`gate_helper_launch` 完整但无调用方）
- **codex `app_package.rs:109-141`**（`verify_registered_core_runner` —— 用 `QueryFullProcessImageNameW` 验证运行中进程映像）

---

## 一、★★★★★ 缺口的两半

### 1.1 哈希未注入

```rust
pub fn expected_helper_sha256() -> &'static str {
    "UNPINNED"      // ← 硬编码占位符
}
```

**〔★★★★ 后果〕** `verify_helper_hash` 早返回 `HashVerdict::Unpinned` →
`gate_helper_launch` 拒绝 →
**但实际上没人调用它，所以「拒绝」也没发生。**

### 1.2 `gate_helper_launch` 无生产调用方

```rust
pub fn gate_helper_launch(helper_path: &Path, expected: &str) -> Result<LocationTrust, String> {
    let verdict = verify_helper_hash(helper_path, expected)?;   // 硬门禁
    if !verdict.is_trusted() { return Err(verdict.explain()); }
    let dir = helper_path.parent()...;
    Ok(classify_location_by_pattern(dir))                        // 软提示
}
```

**〔★★★★★ 机制完整，但**从未被调用** → 等于不存在。〕**

---

## 二、★★★★★ 修复 1：编译期注入（`option_env!`）

```rust
pub fn expected_helper_sha256() -> &'static str {
    const INJECTED: Option<&'static str> = option_env!("JLC_HELPER_SHA256");
    match INJECTED {
        Some(v) if !v.is_empty() => v,
        _ => "UNPINNED",
    }
}
```

**〔★★★★★ 为什么用 `option_env!` 而不是 `env!`〕**
- `env!` 变量缺失时**编译失败** → 开发构建（没打包 helper）**无法编译** → **不可接受**
- `option_env!` 缺失时返回 `None` → 退化为 `UNPINNED`（校验时拒绝执行）
- **→ 开发构建能编，发布构建必须注入**

**〔★★★★ 用法（打包脚本）〕**
```bat
set JLC_HELPER_SHA256=<64 位小写十六进制>
cargo build --release
```

**〔★★★ 为什么不需要 `build.rs`〕**
`option_env!` 在编译期读取**环境变量** → 打包脚本 `set` 一下即可 → **少一个构建脚本**。

---

## 三、★★★★★ 实测发现的真实缺陷：空串未归为「未注入」

### 3.1 现象

**〔用四种环境变量变体实测〕**

| 环境变量 | 修复前 | 修复后 |
|---|---|---|
| 未设置 | ✅ 74 passed | ✅ |
| **空串** | ❌ **测试失败** | ✅ **退化为 UNPINNED** |
| 合法哈希 | ✅ | ✅ |
| 长度错（63） | ✅ 失败（正确） | ✅ 失败（正确） |

### 3.2 ★★★★★ 根因

**`option_env!("JLC_HELPER_SHA256")` 在变量**存在但为空**时返回 `Some("")`（不是 `None`）。**

**〔★★★★ 于是两处对「未注入」的定义不一致：〕**
- `expected_helper_sha256()` 返回**空串**
- `verify_helper_hash:643` 的判定是 `expected == "UNPINNED" || expected.is_empty()`

**〔★★★ 结果〕** 调用方拿到空串，错误信息却说「未注入」→ **语义混乱**。

### 3.3 ★★★★★ 修法

```rust
Some(v) if !v.is_empty() => v,
_ => "UNPINNED",
```

**〔★★ 什么情况会出现空串〕** 打包脚本写 `set JLC_HELPER_SHA256=`（忘记填值）→
变量存在但为空 → **必须退化为 `UNPINNED`（拒绝执行）**，
而不是拿空串去比对（那样 hash 校验会静默失败）。

---

## 四、★★★★★ 修复 2：接线到 `RealSpawner::spawn`

```rust
fn spawn(&mut self, pipe_in: &str, pipe_out: &str) -> Result<u32, String> {
    if self.enforce_hash_gate {
        let expected = crate::setup_helper::expected_helper_sha256();
        crate::setup_helper::gate_helper_launch(Path::new(&self.exe), expected)?;
    }
    match spawn_helper(...) { ... }
}
```

**〔★★★★★ 为什么放在 `spawn` 里〕**
`RealSpawner` 是**唯一的真实启动路径** →
门禁放这里 → **不可能绕过**（除非直接调 `spawn_helper`）。

**〔★★★★ 门禁失败的效果〕**
`gate_helper_launch` 返回 `Err` → `spawn` 返回 `Err` →
`orchestrate` 得到 `OrchestrationError::Spawn` → **helper 根本没启动**。

### 4.1 ★★★★★ 默认安全：`enforce_hash_gate: true`

**〔★★★★ 为什么默认 `true`〕**
「默认安全」—— 宁可开发环境跑不起来（需要显式关闭），
也不要默认放行未验证的 helper。

**〔★★ 但开发环境需要能关〕**
未注入时 `UNPINNED` → 门禁拒绝 → 开发时无法跑集成测试
→ 提供 **`with_hash_pinning(false)`**（**名字刺眼**，提醒这是降级）。

**〔★★ 关闭后仍有的保护〕**
`spawn_helper` 用 `CreateProcessWithLogonW`（沙箱账户身份）→
即使 helper 被替换，它**仍在沙箱账户下运行**（权限受限）→
**不是完全无保护，但失去了「文件完整性」这一层。**

---

## 五、★★★★★ codex 的做法（对照）

**`app_package.rs:109-141`（`verify_registered_core_runner`）：**
```rust
① process_package_name(process)?         // 进程的包标识（MSIX）
② staged_package_root(name)              // 包被 OS 暂存的根目录
③ expected == staged/app/resources/codex-command-runner.exe
④ QueryFullProcessImageNameW(process)    // ★ 运行中进程的真实映像路径
⑤ image == expected
```

**〔★★★★★ 关键差异〕**
- **codex**：验证**运行中的进程映像**（`QueryFullProcessImageNameW`）
- **我方**：验证**磁盘上的文件哈希**

**〔★★★★ codex 的方式更强〕**
- 不依赖构建时注入
- 直接验证**运行时真实状态**
- 防「换成不同内容的文件」+ 防「用别的路径冒充」

**〔★★★ 但 codex 这版依赖 MSIX 包身份（`process_package_name`）→ 我方无 MSIX → 无法照搬。〕**

**〔★★★★ 结论〕我方应**两者都用**：**
- 启动前：文件哈希（已有）
- 启动后：`QueryFullProcessImageNameW`（**待实现**）

**→ 记为下一步。**

---

## 六、测试（1104 个，新增 4 个）

| 测试 | 覆盖 |
|---|---|
| **`hash_gate_is_enabled_by_default`** | ★★★★★ **默认安全** |
| `with_hash_pinning_can_disable_the_gate` | 显式关闭 |
| **★★★★★ `spawn_refuses_when_hash_is_unpinned`** | **门禁拒绝 + 不启动进程** |
| `spawn_with_gate_disabled_reaches_spawn_helper` | 对照：关闭后走到 `spawn_helper` |

### 6.1 ★★★★★ 最关键的测试

```rust
let mut s = RealSpawner::new("C:\\definitely-not-a-real-helper-xyz.exe", ...);
let r = s.spawn("\\\\.\\pipe\\jlc-x-in", "\\\\.\\pipe\\jlc-x-out");

match r {
    Err(msg) => { /* 应被门禁拒绝（哈希/文件问题） */ }
    Ok(pid) => panic!("★★★★★ 门禁未生效 —— 竟然启动了进程 pid={pid}"),
}
assert!(s.process.is_none(), "★★★★★ 门禁拒绝后不该有进程句柄");
```

**〔★★★★ 关键判据：`s.process.is_none()` —— 证明真的没启动进程。〕**

### 6.2 ★★★★★ 四种环境变量变体实测

| 环境变量 | 结果 | 判定 |
|---|---|---|
| 未设置 | `74 passed` | ✅ |
| **空串** | `74 passed` | ✅ **退化为 `UNPINNED`** |
| 合法哈希 | `74 passed` | ✅ |
| **长度错（63）** | **FAILED** | ✅ **暴露格式问题** |

---

## 七、★★★★★ 顺带修复的资源泄漏

### 7.1 我引入的两条路径

**〔`jlc-hashfmt-*`（2 个残留）〕**
测试里有多处 `panic!` → panic **跳过**末尾的 `remove_dir_all` → **目录残留**。
**〔修法〕** 用 `Drop` guard 保证 panic 时也清理。

**〔`jlc-a8-write-ace-bool-w-*`（2 个残留）〕**
`Write` 类型的 deny mask 含 `DELETE` → 连 `Everyone` 都被拒绝删除 →
`remove_dir_all` **失败**，但 **`let _ =` 忽略了错误** → 测试仍通过 → 残留。
**〔修法〕** ①先 `revoke_deny_ace` 再删 ②**改成 `expect()` 让失败可见**。

**〔★★★★★ 实测验证〕** 修复后这两条路径**零残留**（原各 2 个）。

### 7.2 ★★★★ 但暴露了**更大范围的既有缺陷**

**〔实测：跑完全量测试后有 20 个残留〕**

| 前缀 | 数量 |
|---|---|
| `jlc-u1` | **12** |
| `jlc-s4` | **5** |
| `jlc-h1` | **2** |
| `jlc-i4` | **1** |

**〔★★★★ 这 20 个不是本轮引入的 → 是长期存在的资源泄漏。〕**

**→ 如实记录，下一轮修。**

---

## 八、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| **★★★★★ `QueryFullProcessImageNameW` 验证未实现** | ⚠️ codex 的**更强方案**（验证运行中进程映像），我方只有文件哈希 |
| **★★★★ 20 个既有测试的资源泄漏** | ⚠️ `jlc-u1`(12) / `jlc-s4`(5) / `jlc-h1`(2) / `jlc-i4`(1) |
| **★★★ 注入后的端到端未实测** | ⚠️ 未在**真实打包产物**上验证「注入正确哈希 → helper 启动成功」 |
| **★★ MSIX 包身份验证未实现** | ⚠️ codex 依赖 MSIX；我方无 MSIX → 无法照搬 |

### 8.1 ★★★★★ 如实标注：哈希门禁的**信任链边界**

**〔防得了〕** helper 被换成**不同内容**的文件。

**〔防不了〕**
- 主程序本身被替换（那哈希常量也一起被换 → **校验自洽**）
- 攻击者有主程序的写权限 → 改常量 + 改 helper → **一起绕过**

**→ 哈希校验的信任根是「主程序 exe 的完整性」，
而主程序的完整性依赖代码签名 / 安装包完整性（本项之外）。**

---

## 九、下一步

**优先级最高的两项：**

| 优先级 | 项 | 理由 |
|---|---|---|
| **高** | **`QueryFullProcessImageNameW` 验证** | codex 的**更强方案**，补上我方最弱的环节 |
| **中** | **修 20 个资源泄漏** | 真实的测试卫生问题 |

**→ 下一步：`QueryFullProcessImageNameW`（验证运行中进程映像）。**
