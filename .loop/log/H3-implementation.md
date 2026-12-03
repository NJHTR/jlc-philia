# H3 实现日志：elevated runner IPC（帧协议）

**日期**：阶段二第 30 项（第 3 层第 4 项）
**源码依据**：
- `codex-rs/windows-sandbox-rs/src/elevated/ipc_framed.rs`（237 行）
  - `:24`（`IPC_PROTOCOL_VERSION: u8 = 6`）
  - `:28`（`FramedMessage { version, message }`）
  - `:35`（`Message` 枚举 —— **9 种消息**）
  - `:96`（`OutputStream { Stdout, Stderr }`）
  - `:124`（`ErrorStage` —— **3 种阶段**）
  - `:155`（`encode_bytes` / `decode_bytes` —— base64）
- `codex-rs/windows-sandbox-rs/src/framed_io.rs`（83 行）
  - `:14`（`MAX_FRAME_LEN = 8 * 1024 * 1024`）
  - `:18`（`write_frame` —— **4 字节小端长度 + JSON**）
  - `:30`（`read_frame`）
  - `:48`（`wait_for_complete_frame` —— `PeekNamedPipe` 轮询）

---

## 一、★★★ 协议结构（照 codex 的 9 种消息）

**父 → runner（5 种）：**
| 消息 | 用途 |
|---|---|
| `SpawnRequest` | 启动子进程 |
| `Stdin` | 写 stdin |
| `CloseStdin` | 关闭 stdin |
| `Resize` | 调整 PTY 窗口 |
| `Terminate` | 终止 |

**runner → 父（4 种）：**
| 消息 | 用途 |
|---|---|
| `SpawnReady` | 子进程已启动（含 PID） |
| `Output` | stdout/stderr 数据 |
| `Exit` | 退出码 + `timed_out` |
| `Error` | 错误 + `stage` + `windows_error_code` |

### 1.1 ★★★ 三个「为什么」

**① 为什么数据用 base64？**
帧是 **JSON** → JSON 字符串必须是 UTF-8 →
子进程输出可能是**任意字节**（GBK 编码、二进制）→ 必须 base64。

**② 为什么 `ExitPayload` 必须区分 `timed_out`？**
超时被杀 → 退出码可能是任意值（如 `1`）→
若不区分，会误报「命令失败」而不是「命令超时」。

**③ 为什么 `ErrorStage` 必须分三种？**
| 阶段 | 含义 | 排查方向 |
|---|---|---|
| `ReadSpawnRequest` | 父进程发错了 | **我的 bug** |
| `SpawnChild` | runner 无法启动子进程 | 环境/权限问题 |
| `WriteSpawnReady` | 管道断了 | runner 或被终止 |

**→ 三种的排查方向完全不同。**

---

## 二、★★★★★ 对 codex 的一个真实缺陷的修正

### 2.1 codex 的 `read_frame`（`framed_io.rs:30`）

```rust
match reader.read_exact(&mut len_buf) {
    Ok(()) => {}
    Err(err) if err.kind() == UnexpectedEof => return Ok(None),   // ← 任何 EOF 都当「流结束」
    ...
}
```

### 2.2 缺陷

**`read_exact` 在读到 1~3 字节后遇到 EOF 也返回 `UnexpectedEof`** →
被当成「正常结束」→ **那 1~3 个字节被静默丢弃**。

### 2.3 危害场景

发送方写了**半个长度前缀**就崩溃（或连接被切断）→
接收方认为「流正常结束」→ **把不完整的消息当成「没有消息」** →
**上层以为命令正常完成，实际数据丢了。**

### 2.4 我方修正

区分两种情况：
| 情况 | 结果 |
|---|---|
| **一个字节都没读到** | `Ok(None)`（真正的 EOF） |
| **读到了部分字节** | **`Err(TruncatedFrame { stage, got, want })`** |

```rust
let mut filled = 0usize;
while filled < 4 {
    match reader.read(&mut len_buf[filled..]) {
        Ok(0) => break,
        Ok(n) => filled += n,
        Err(e) if e.kind() == Interrupted => continue,
        Err(e) => return Err(FrameError::Io(e.to_string())),
    }
}
if filled == 0 { return Ok(None); }              // ★ 真 EOF
if filled < 4 { return Err(TruncatedFrame{...}); }  // ★★★ 截断 = 错误
```

**→ payload 同样处理（`stage: "payload"`）。**

**有测试 4 个：**
- `empty_stream_returns_none`
- `truncated_length_prefix_is_error_not_eof`（1/2/3 字节都测）
- `truncated_payload_is_error_not_eof`
- `truncated_frame_error_message_is_clear`

**破坏场景①② → 2 个测试失败 ✅**

---

## 三、★★★ 长度上限（分配前检查）

```rust
pub const MAX_FRAME_LEN: usize = 8 * 1024 * 1024;

// ★ 先检查再分配
if len > MAX_FRAME_LEN {
    return Err(FrameError::TooLarge(len));
}
let mut payload = vec![0u8; len];
```

**〔攻击场景〕**
长度前缀是**不可信输入**：攻击者声明 `len = 0xFFFFFFFF` →
若不检查就 `vec![0u8; 4GB]` → **OOM**。

**〔实测 `probe_framing` 确认 codex 做对了〕**

**有测试 2 个 + 破坏场景③。**

### 3.1 ★★★ 一个测试的稳定性修复（重要）

**第一版测试用 `0xFFFFFFFF`（4GB）验证「分配前检查」→ 破坏验证不稳定！**

**〔根因〕**
破坏场景③ 删除检查后 → 实现真的 `vec![0u8; 4GB]` →
**可能 OOM / abort / 极慢（>180s）** → 破坏验证被判为「挂起」→
**间歇性失败**（实测：3 次运行中 1 次失败）。

**〔修正〕用有界的大长度 `MAX_FRAME_LEN + 1`（8MB+1）**
- 正确实现 → 立即 `TooLarge`（不分配）
- 破坏后 → 分配 8MB+1（便宜），读 0 字节 → **`TruncatedFrame`**
→ 断言「必须是 `TooLarge`」能稳定区分两者，且**不会 OOM**。

**〔★ 局限如实记录〕**
不能验证「真的没分配 4GB」，但「不分配 8MB+1」已经证明了
「检查在分配前」这个**逻辑顺序** → 4GB 是同一逻辑的极端情况。

---

## 四、★★ base64（自己实现，不加依赖）

**〔为什么自己写 30 行〕**
不引入新依赖（避免版本/供应链问题）。

**〔严格性（三条）〕**
| 检查 | 测试 |
|---|---|
| 长度必须是 4 的倍数 | `base64_decode_rejects_bad_length` |
| 非法字符必须报错 | `base64_decode_rejects_bad_char` |
| **padding 只能在位置 2/3** | `base64_decode_rejects_bad_padding` |

**〔RFC 4648 标准向量全测〕**
```text
""       → ""
"f"      → "Zg=="
"fo"     → "Zm8="
"foo"    → "Zm9v"
"foob"   → "Zm9vYg=="
"fooba"  → "Zm9vYmE="
"foobar" → "Zm9vYmFy"
```

**〔二进制往返〕** `(0u8..=255)` 全字节往返无损。

**破坏场景⑤⑥⑦ → 3 个测试失败 ✅**

---

## 五、测试（27 个）

| 组 | 数量 | 覆盖 |
|---|---|---|
| 常量 | 1 | `MAX_FRAME_LEN = 8MB` |
| **base64** | 6 | 往返 ASCII / **RFC 向量** / **二进制** / 拒长度 / 拒字符 / **拒 padding** |
| **帧往返** | 3 | runner 事件 / 父命令 / **前缀等于 payload 长度** |
| **★★★★★ 截断检测** | 4 | **空流→None** / **前缀截断→Err** / **payload 截断→Err** / 错误信息清晰 |
| **★★★ 长度上限** | 3 | 超大拒绝 / **有界大长度** / **写端拒绝且不留半帧** |
| 版本 | 3 | 接受相同 / 拒绝不同 / `Frame::version()` |
| 序列化形状 | 5 | snake_case / error 形状 / 阶段解释非空 / **解释互不相同** / **timed_out 影响相等性** |
| 多帧流 | 1 | 连续 3 帧依次读出 + 读完后 EOF |

---

## 六、破坏验证（`break-test-h3.cjs`）

**9 个破坏全部被捕获 + 无害改动通过，连续 4 次运行稳定**

| # | 破坏 | 抓到者 |
|---|---|---|
| **①** | **★★★★★ 截断前缀当 EOF（codex 的缺陷）** | `truncated_length_prefix_is_error_not_eof` |
| **②** | **★★★ 截断 payload 当 EOF** | `truncated_payload_is_error_not_eof` |
| **③** | 删掉长度上限检查 | 2 个测试 |
| **④** | 写端不检查长度 | `write_rejects_oversized_payload` |
| **⑤** | base64 不校验长度 | `base64_decode_rejects_bad_length` |
| **⑥** | base64 不校验非法字符 | `base64_decode_rejects_bad_char` |
| **⑦** | base64 不校验 padding 位置 | `base64_decode_rejects_bad_padding` |
| **⑧** | 版本检查总是通过 | `version_check_rejects_different` |
| **⑨** | `timed_out` 不影响相等性 | `exit_payload_distinguishes_timeout` |
| ⑩ | 只改注释 | ✅ 不误报 |

### 6.1 ★★★ 两个破坏方式的修正（都因编译/语义问题）

**场景③ 第一版**：把检查「移到分配之后」→
**先分配 4GB → OOM** → 没有 `test result` → 被判 `suspect_empty` 而非 `test_fail`。

**→ 改成「删掉检查」+ 测试用有界大长度**（见 §3.1）。

**场景⑨ 第一版**：手写 `impl PartialEq` →
**E0119 conflicting implementations**（因为 `#[derive(PartialEq, Eq)]` 已生成）。

**→ 改成「先从 derive 去掉 `PartialEq, Eq`，再手写」**。

### 6.2 ★★★★★ 一个更深的稳定性根因：`panic = "abort"`

**〔现象〕**
9 个场景都显示 ✅，但判读说 `false`。间歇性（4 次运行中 1 次失败）。

**〔根因〕**
`Cargo.toml` 里 `[profile.release] panic = "abort"` →
断言失败时**进程直接 abort**（不 unwind）→
cargo test **不产生 `test result` 行** →
被判为 `suspect_empty`（既不是 pass 也不是 test_fail）→ ❌。

**〔修正〕**
把「**没有 `test result` 且不是编译失败**」归为 `crashed`（有效捕获）。

**〔为什么这样安全〕**
编译失败已被前面的分支排除。
「编译成功但测试一个都没跑」本身就是异常 → 算捕获合理。

**→ 修正后连续 4 次运行全部通过、残留 0。**

### 6.3 ★★★ `panic = "abort"` 也影响了测试目录清理

**〔发现〕**
破坏验证每跑一次留下 25 个残留目录。

**〔根因〕**
`panic = "abort"` → **RAII 守卫无效**（`Drop` 不执行）→
测试里 `let _ = fs::remove_dir_all(&home);` 在 panic 时被跳过。

**〔修正：`sweep_stale_dirs()`（RAII 的替代）〕**
每次 `tmp_home()` 调用时，先扫同前缀目录，删掉 **mtime 超过 1 小时**的。

**〔为什么阈值 1 小时〕**
一次 `cargo test` 最长几分钟 → 1 小时前的目录肯定是残留。
正在使用的目录 mtime 很新 → 不会被误删。

**〔实测验证〕**
造一个 mtime 为 2 小时前的 `jlc-h2-STALE-TEST` → 跑测试 → **被清掉 ✅**

**〔★ 一个陷阱〕**
第一次验证时 sweep 没生效 —— 因为 **cargo 用了缓存的测试二进制**。
→ `cargo test --no-run` 强制重建后才生效。

**〔最终效果〕** 134 → 0，且每次破坏验证后仍为 0。

---

## 七、构建产物检查

```text
[1] build --release    exit 0
[2] jlc-sandbox.exe (226 KB)
[3] --recon: exit=0, 612 字节
[4] lib 单测 613 passed
    no_reparse 集成 6 passed
    acl_mutex 集成 5 passed
[5] 系统完整性 + ★ H3 特有检查
    TEMP ACL 完整: ✅
    无残留 UAC 进程: ✅
    测试临时目录无残留: ✅
    H3 不建管道（只做帧编解码）: ✅
```

---

## 八、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| **★★★ 真实命名管道通信** | ⚠️ **未实现** —— 本项只做**帧编解码**，不建管道、不连 runner |
| **`PeekNamedPipe` 轮询（`wait_for_complete_frame`）** | ⚠️ **未实现** —— codex 用它避免阻塞读；我方只做同步读 |
| **协议握手时序** | ⚠️ 未验证（`SpawnRequest` → `SpawnReady` 的顺序） |
| **真实 runner 的兼容性** | ⚠️ 未验证（runner 可执行文件不存在） |
| **并发多帧** | ⚠️ 只测了单线程顺序读写 |
| **8MB 帧的真实传输** | ⚠️ 只测了拒绝，没测「刚好 8MB 能通过」 |

### 8.1 ★★★ 本项的真实边界

**H3 只做「帧的编解码」，不做「管道的建立与通信」。**

**〔为什么分两步〕**
管道建立需要 `CreateNamedPipeW` + 提权 → 与 S1 同类问题（需 UAC）。
→ 先把**协议**（可完整测试）做好，管道留给后续。

**〔能验证什么〕**
- ✅ 帧格式（长度前缀 + JSON）
- ✅ 截断检测（对 codex 缺陷的修正）
- ✅ 长度上限（分配前检查）
- ✅ base64 严格性
- ✅ 版本检查
- ✅ 9 种消息的序列化形状

**〔不能验证什么〕**
- ❌ 管道能否建立
- ❌ runner 能否真的通信
- ❌ `PeekNamedPipe` 轮询的实际行为

### 8.2 ★★ 与 codex 的两处**未实现**（如实记录）

| codex 有 | 我方 |
|---|---|
| `wait_for_complete_frame`（`PeekNamedPipe` 轮询 + 超时） | ❌ 未实现 |
| `MAX_FRAME_LEN` 在 `wait_for_complete_frame` 里也检查 | ❌ 未实现（因为没有那个函数） |

**〔为什么没实现〕**
`wait_for_complete_frame` 是**阻塞读的替代方案**（避免读半个帧就阻塞）。
它需要真实管道句柄 → **没有管道就无法测试** →
**→ 实现它会是「不可验证的代码」→ 不如不写，如实记录。**

### 8.3 ★★★ 一个设计取舍

**codex 的 `FramedMessage` 用 `#[serde(flatten)]` 把 `message` 摊平。**
**我方用 `#[serde(untagged)] enum Frame` + `#[serde(flatten)]`。**

**〔差异〕**
| | codex | 我方 |
|---|---|---|
| 形状 | `{version, type, payload}` | `{version, type, payload}`（相同） |
| 类型安全 | 单一 `Message` 枚举（9 变体） | **拆分** `ParentCommand`(5) + `RunnerEvent`(4) |
| 方向检查 | 运行时（收到不该收的消息要手判） | **编译期**（父进程只收 `RunnerEvent`） |

**→ 我方的拆分让「方向」成为类型的一部分**，减少运行时检查。

---

## 九、下一步

**剩余 3 项：I6 / U1 / W3。**

**都是「验证/加固」性质，不是全新功能。**
