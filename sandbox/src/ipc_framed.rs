//! H3：提权 runner 的 IPC 协议（长度前缀 + JSON 帧）。
//!
//! 〔为什么需要〕
//! command-runner 是**独立进程**（H2 解析它）→ 父进程与它之间需要**通信**：
//! · 父 → runner：启动请求、stdin、关闭 stdin、调整窗口、终止
//! · runner → 父：启动确认、stdout/stderr 数据、退出码、错误
//!
//! 〔源码依据〕
//! codex `elevated/ipc_framed.rs`（237 行）：
//!   · `:24`（`IPC_PROTOCOL_VERSION: u8 = 6`）
//!   · `:28`（`FramedMessage { version, message }`）
//!   · `:35`（`Message` 枚举 —— 9 种消息）
//!   · `:96`（`OutputStream { Stdout, Stderr }`）
//!   · `:124`（`ErrorStage { ReadSpawnRequest, SpawnChild, WriteSpawnReady }`）
//!   · `:155`（`encode_bytes` / `decode_bytes` —— base64）
//!
//! codex `framed_io.rs`（83 行）：
//!   · `:14`（`MAX_FRAME_LEN = 8 * 1024 * 1024`）
//!   · `:18`（`write_frame` —— **4 字节小端长度 + JSON**）
//!   · `:30`（`read_frame`）
//!   · `:48`（`wait_for_complete_frame` —— `PeekNamedPipe` 轮询）
//!
//! 〔★★★★★ 实测依据（`probe_framing`，此前已跑）〕
//! | 实测 | 结果 |
//! |---|---|
//! | 8MB 上限**在分配之前**检查 | ✅ 正确 |
//! | **前缀不足 4 字节** | ❌ **未报错，被当成 EOF → 静默丢帧** |
//!
//! 〔★★★ 第二个实测发现及其修正〕
//! codex 的 `read_frame`：
//! ```rust
//! match reader.read_exact(&mut len_buf) {
//!     Ok(()) => {}
//!     Err(err) if err.kind() == UnexpectedEof => return Ok(None),   // ← 任何 EOF 都当「流结束」
//!     ...
//! }
//! ```
//! **问题**：`read_exact` 在**读到 1~3 字节后**遇到 EOF，也返回 `UnexpectedEof` →
//! 被当成「正常结束」→ **那 1~3 个字节的数据被静默丢弃**。
//!
//! 〔为什么这很危险〕
//! 若发送方写了半个长度前缀就崩溃 → 接收方认为「流正常结束」→
//! **把不完整的消息当成「没有消息」** → 上层以为命令正常完成，实际数据丢了。
//!
//! 〔我方修正〕
//! 区分「**一个字节都没读到**」（真正的 EOF = `Ok(None)`）与
//! 「**读到了部分字节**」（`TruncatedFrame` 错误）。

use std::io::{Read, Write};

use serde::{Deserialize, Serialize};

/* ────────────────────────────────────────────────────────────
 * 一、常量
 * ──────────────────────────────────────────────────────────── */

/// IPC 协议版本。
///
/// 来源：codex `ipc_framed.rs:24`（`IPC_PROTOCOL_VERSION: u8 = 6`）
///
/// 〔★ 为什么不照抄 6〕
/// 协议是我方自己的（消息字段不同）→ 版本号独立。
/// **但语义照抄**：版本号用于「新旧 runner 不匹配」的快速检测。
pub const IPC_PROTOCOL_VERSION: u8 = 1;

/// 单个帧的最大长度（字节）。
///
/// 来源：codex `framed_io.rs:14`（`MAX_FRAME_LEN = 8 * 1024 * 1024`）
///
/// 〔★★ 为什么必须有上限〕
/// 长度前缀是**不可信输入**：攻击者（或被攻陷的 runner）可声明
/// `len = 0xFFFFFFFF` → 接收方 `vec![0u8; 4GB]` → **内存耗尽/OOM**。
/// → **必须在分配之前检查**（实测 `probe_framing` 确认 codex 做对了）。
pub const MAX_FRAME_LEN: usize = 8 * 1024 * 1024;

/* ────────────────────────────────────────────────────────────
 * 二、★★★ 消息类型（照 codex 的 9 种）
 * ──────────────────────────────────────────────────────────── */

/// 父 → runner 的命令。
///
/// 来源：codex `ipc_framed.rs:35`（`Message` 枚举的前 5 个变体）
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ParentCommand {
    /// 启动子进程。
    SpawnRequest { payload: SpawnRequest },
    /// 向子进程 stdin 写数据。
    Stdin { payload: StdinPayload },
    /// 关闭子进程 stdin。
    CloseStdin { payload: EmptyPayload },
    /// 调整 PTY 窗口大小。
    Resize { payload: ResizePayload },
    /// 终止子进程。
    Terminate { payload: EmptyPayload },
}

/// runner → 父 的事件。
///
/// 来源：codex `ipc_framed.rs:35`（`Message` 枚举的后 4 个变体）
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum RunnerEvent {
    /// 子进程已启动。
    SpawnReady { payload: SpawnReady },
    /// stdout/stderr 数据。
    Output { payload: OutputPayload },
    /// 子进程退出。
    Exit { payload: ExitPayload },
    /// runner 出错。
    Error { payload: ErrorPayload },
}

/// 一个带版本号的帧。
///
/// 来源：codex `ipc_framed.rs:28`（`FramedMessage { version, message }`）
///
/// 〔★ 为什么把 version 放在**外层**而不是每个消息里〕
/// 1. 每个帧只有一个版本号（不重复）
/// 2. 接收方**先检查版本再解析消息** → 版本不匹配时不必理解消息结构
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Frame {
    /// 父 → runner。
    Parent {
        version: u8,
        #[serde(flatten)]
        command: ParentCommand,
    },
    /// runner → 父。
    Runner {
        version: u8,
        #[serde(flatten)]
        event: RunnerEvent,
    },
}

impl Frame {
    /// 帧的协议版本。
    pub fn version(&self) -> u8 {
        match self {
            Self::Parent { version, .. } | Self::Runner { version, .. } => *version,
        }
    }

    /// 版本是否兼容。
    ///
    /// 〔★ 为什么是「相等」而不是「>=」〕
    /// 协议变更是**破坏性**的（字段增删）→ 必须精确匹配。
    /// 若未来需要向后兼容 → 再引入 minor 版本。
    pub fn is_compatible(&self) -> bool {
        self.version() == IPC_PROTOCOL_VERSION
    }
}

/* ────────────────────────────────────────────────────────────
 * 三、payload 类型
 * ──────────────────────────────────────────────────────────── */

/// 启动请求。
///
/// 来源：codex `ipc_framed.rs:55`（`SpawnRequest`）
///
/// 〔★★ 与 codex 的差异〕
/// codex 的 `SpawnRequest` 有 12 个字段，含 `permission_profile` /
/// `workspace_roots` / `cap_sids` / `private_desktop_name` 等 ——
/// 那些是 codex 的沙箱模型。
/// 我方用**自己的** `SandboxPolicy` + `ConfinedCommand` 语义 →
/// 字段更少但覆盖同样的信息。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SpawnRequest {
    /// 命令行（`argv[0]` 是程序，其余是参数）。
    ///
    /// 〔★ 为什么是 `Vec<String>` 而不是单个字符串〕
    /// 避免**命令行解析**——那是最容易出注入漏洞的地方。
    /// 直接传 argv 数组 → runner 用 `CreateProcessAsUserW` 的 `lpCommandLine`
    /// 拼接时仍需转义，但**语义明确**。
    pub command: Vec<String>,
    /// 工作目录。
    pub cwd: std::path::PathBuf,
    /// 环境变量。
    pub env: std::collections::BTreeMap<String, String>,
    /// 超时（毫秒）。`None` = 无超时。
    pub timeout_ms: Option<u64>,
    /// 是否需要 PTY（伪终端）。
    pub tty: bool,
    /// stdin 是否保持打开。
    #[serde(default)]
    pub stdin_open: bool,
    /// 沙箱策略名（`read-only` / `workspace-write` / `danger-full-access`）。
    ///
    /// 〔★ 为什么传名字而不是结构〕
    /// runner 独立进程，若传完整结构 → 结构变更会导致 runner 不兼容。
    /// 传名字 → runner 用 `parse_policy_name` 解析（Y2 已实现，**不静默回退**）。
    pub policy_name: String,
    /// 可写根（`workspace-write` 时需要）。
    #[serde(default)]
    pub writable_roots: Vec<std::path::PathBuf>,
    /// 网络是否允许。
    #[serde(default)]
    pub network_enabled: bool,
}

/// 启动确认。
///
/// 来源：codex `ipc_framed.rs:78`（`SpawnReady { process_id }`）
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct SpawnReady {
    /// 子进程 PID。
    pub process_id: u32,
}

/// 输出数据。
///
/// 来源：codex `ipc_framed.rs:84`（`OutputPayload { data_b64, stream }`）
///
/// 〔★ 为什么用 base64 而不是原始字节〕
/// 帧是 **JSON** → JSON 字符串必须是 UTF-8 →
/// 子进程输出可能是**任意字节**（GBK 编码、二进制）→ 必须 base64。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OutputPayload {
    /// base64 编码的数据。
    pub data_b64: String,
    /// 来自哪个流。
    pub stream: OutputStream,
}

/// 输出流。
///
/// 来源：codex `ipc_framed.rs:96`（`OutputStream { Stdout, Stderr }`）
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OutputStream {
    Stdout,
    Stderr,
}

/// stdin 数据。
///
/// 来源：codex `ipc_framed.rs:106`（`StdinPayload { data_b64 }`）
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StdinPayload {
    pub data_b64: String,
}

/// PTY 调整。
///
/// 来源：codex `ipc_framed.rs:112`（`ResizePayload { rows, cols }`）
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResizePayload {
    pub rows: u16,
    pub cols: u16,
}

/// 退出状态。
///
/// 来源：codex `ipc_framed.rs:119`（`ExitPayload { exit_code, timed_out }`）
///
/// 〔★★ 为什么必须区分 `timed_out`〕
/// 超时被杀 → 退出码可能是任意值（如 `1`）→
/// 若不区分，会误报「命令失败」而不是「命令超时」。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct ExitPayload {
    pub exit_code: i32,
    pub timed_out: bool,
}

/// 错误。
///
/// 来源：codex `ipc_framed.rs:127`（`ErrorPayload { message, stage, windows_error_code }`）
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ErrorPayload {
    pub message: String,
    pub stage: ErrorStage,
    /// Win32 错误码（若有）。
    ///
    /// 〔★ 为什么单独存码而不是只存 message〕
    /// message 是人读的；**码**可以程序判定（如 `5 = ACCESS_DENIED`）。
    #[serde(default)]
    pub windows_error_code: Option<u32>,
}

/// 出错的阶段。
///
/// 来源：codex `ipc_framed.rs:136`（`ErrorStage`）
///
/// 〔★★ 为什么必须区分阶段〕
/// `ReadSpawnRequest` 失败 → **父进程发错了**（我的 bug）
/// `SpawnChild` 失败 → **runner 无法启动子进程**（环境/权限问题）
/// `WriteSpawnReady` 失败 → **管道断了**（runner 或被终止）
/// → 三种的排查方向完全不同。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorStage {
    /// 读启动请求失败。
    ReadSpawnRequest,
    /// 启动子进程失败。
    SpawnChild,
    /// 写启动确认失败。
    WriteSpawnReady,
}

impl ErrorStage {
    pub fn explain(&self) -> &'static str {
        match self {
            Self::ReadSpawnRequest => "runner 读取启动请求失败（父进程的请求格式有问题）",
            Self::SpawnChild => "runner 无法启动子进程（权限/环境问题）",
            Self::WriteSpawnReady => "runner 无法写启动确认（管道可能已断）",
        }
    }
}

/// 空 payload。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct EmptyPayload {}

/* ────────────────────────────────────────────────────────────
 * 四、base64
 * ──────────────────────────────────────────────────────────── */

/// base64 编码表（标准字母表）。
const B64_ALPHABET: &[u8; 64] =
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/// base64 编码（无 padding 变体：末尾用 `=` 补齐）。
///
/// 来源：codex `ipc_framed.rs:155`（`encode_bytes` 用 `STANDARD`）
///
/// 〔★ 为什么自己实现而不是加依赖〕
/// 项目已有 `base64` 依赖吗？—— **不确定** → 自己实现 30 行更安全
/// （不引入新依赖，避免版本/供应链问题）。
pub fn encode_bytes(data: &[u8]) -> String {
    let mut out = String::with_capacity((data.len() + 2) / 3 * 4);

    for chunk in data.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = *chunk.get(1).unwrap_or(&0) as u32;
        let b2 = *chunk.get(2).unwrap_or(&0) as u32;
        let triple = (b0 << 16) | (b1 << 8) | b2;

        out.push(B64_ALPHABET[((triple >> 18) & 0x3F) as usize] as char);
        out.push(B64_ALPHABET[((triple >> 12) & 0x3F) as usize] as char);

        if chunk.len() > 1 {
            out.push(B64_ALPHABET[((triple >> 6) & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }

        if chunk.len() > 2 {
            out.push(B64_ALPHABET[(triple & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
    }

    out
}

/// base64 解码。
///
/// 〔★ 严格性〕
/// · 非法字符 → Err
/// · 长度不是 4 的倍数 → Err
/// · padding 位置不正确 → Err
pub fn decode_bytes(data: &str) -> Result<Vec<u8>, String> {
    let bytes = data.as_bytes();

    if bytes.len() % 4 != 0 {
        return Err(format!("base64 长度 {} 不是 4 的倍数", bytes.len()));
    }

    let mut out = Vec::with_capacity(bytes.len() / 4 * 3);

    for (i, chunk) in bytes.chunks(4).enumerate() {
        let mut vals = [0u32; 4];
        let mut pad = 0;

        for (j, &b) in chunk.iter().enumerate() {
            if b == b'=' {
                /* padding 只能在末尾两个位置 */
                if j < 2 {
                    return Err(format!("第 {i} 组的 padding 位置非法（索引 {j}）"));
                }
                pad += 1;
                vals[j] = 0;
            } else {
                vals[j] = decode_char(b)
                    .ok_or_else(|| format!("base64 非法字符 {:?}（第 {i} 组索引 {j}）", b as char))?;
            }
        }

        let triple = (vals[0] << 18) | (vals[1] << 12) | (vals[2] << 6) | vals[3];

        out.push(((triple >> 16) & 0xFF) as u8);
        if pad < 2 {
            out.push(((triple >> 8) & 0xFF) as u8);
        }
        if pad < 1 {
            out.push((triple & 0xFF) as u8);
        }
    }

    Ok(out)
}

fn decode_char(b: u8) -> Option<u32> {
    match b {
        b'A'..=b'Z' => Some((b - b'A') as u32),
        b'a'..=b'z' => Some((b - b'a') as u32 + 26),
        b'0'..=b'9' => Some((b - b'0') as u32 + 52),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    }
}

/* ────────────────────────────────────────────────────────────
 * 五、★★★★★ 帧读写（含对 codex 缺陷的修正）
 * ──────────────────────────────────────────────────────────── */

/// 写一个帧：**4 字节小端长度 + JSON payload**。
///
/// 来源：codex `framed_io.rs:18`（`write_frame`）
///
/// [`MAX_FRAME_LEN`]：超过上限返回 `Err`（**不写半帧**）。
pub fn write_frame<W: Write, T: Serialize>(mut writer: W, message: &T) -> Result<(), FrameError> {
    let payload = serde_json::to_vec(message).map_err(|e| FrameError::Serialize(e.to_string()))?;

    /* ★ 先检查长度再写 */
    if payload.len() > MAX_FRAME_LEN {
        return Err(FrameError::TooLarge(payload.len()));
    }

    let len = payload.len() as u32;
    writer
        .write_all(&len.to_le_bytes())
        .map_err(|e| FrameError::Io(e.to_string()))?;
    writer
        .write_all(&payload)
        .map_err(|e| FrameError::Io(e.to_string()))?;
    writer.flush().map_err(|e| FrameError::Io(e.to_string()))?;

    Ok(())
}

/// 读一个帧。
///
/// 来源：codex `framed_io.rs:30`（`read_frame`）
///
/// # ★★★★★ 与 codex 的一个关键差异（实测发现并修正）
///
/// 〔codex 的实现〕
/// ```rust
/// match reader.read_exact(&mut len_buf) {
///     Ok(()) => {}
///     Err(err) if err.kind() == UnexpectedEof => return Ok(None),   // ← 任何 EOF 都当「流结束」
///     ...
/// }
/// ```
///
/// 〔缺陷〕
/// `read_exact` 在**读到 1~3 字节后**遇到 EOF 也返回 `UnexpectedEof` →
/// 被当成「正常结束」→ **那 1~3 个字节被静默丢弃**。
///
/// 〔危害场景〕
/// 发送方写了半个长度前缀就崩溃（或连接被切断）→
/// 接收方认为「流正常结束」→ **把不完整的消息当成「没有消息」** →
/// 上层以为命令正常完成，**实际数据丢了**。
///
/// 〔我方修正〕
/// 区分两种情况：
/// · **一个字节都没读到** → `Ok(None)`（真正的 EOF，流结束）
/// · **读到了部分字节** → `Err(TruncatedFrame { got })`
///
/// 〔实现方式〕
/// 不用 `read_exact`，而是逐字节读 + 计数（或 `read` 循环）。
pub fn read_frame<R: Read, T: for<'de> Deserialize<'de>>(
    mut reader: R,
) -> Result<Option<T>, FrameError> {
    /* ── 读 4 字节长度前缀，区分「真 EOF」与「截断」── */
    let mut len_buf = [0u8; 4];
    let mut filled = 0usize;

    while filled < 4 {
        match reader.read(&mut len_buf[filled..]) {
            Ok(0) => break, /* EOF */
            Ok(n) => filled += n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(FrameError::Io(e.to_string())),
        }
    }

    if filled == 0 {
        /* ★ 真正的 EOF：流结束 */
        return Ok(None);
    }
    if filled < 4 {
        /* ★★★ 截断：读到了部分前缀 → 这是错误，不是正常结束 */
        return Err(FrameError::TruncatedFrame {
            stage: "长度前缀",
            got: filled,
            want: 4,
        });
    }

    let len = u32::from_le_bytes(len_buf) as usize;

    /* ★★★ 在分配之前检查（照 codex） */
    if len > MAX_FRAME_LEN {
        return Err(FrameError::TooLarge(len));
    }

    /* ── 读 payload，同样区分 EOF 与截断 ── */
    let mut payload = vec![0u8; len];
    let mut filled = 0usize;

    while filled < len {
        match reader.read(&mut payload[filled..]) {
            Ok(0) => break,
            Ok(n) => filled += n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(FrameError::Io(e.to_string())),
        }
    }

    if filled < len {
        return Err(FrameError::TruncatedFrame {
            stage: "payload",
            got: filled,
            want: len,
        });
    }

    let message = serde_json::from_slice(&payload)
        .map_err(|e| FrameError::Deserialize(e.to_string()))?;

    Ok(Some(message))
}

/// 帧读写的错误。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FrameError {
    /// 帧太大（超过 [`MAX_FRAME_LEN`]）。
    TooLarge(usize),
    /// ★★★ 帧被截断（读到了部分数据后 EOF）。
    ///
    /// 〔为什么这是**独立的错误类别**〕
    /// codex 把它当成正常 EOF → 静默丢数据。
    /// 我方必须让调用方知道「流不完整」。
    TruncatedFrame {
        /// 在哪个阶段截断。
        stage: &'static str,
        /// 实际读到多少字节。
        got: usize,
        /// 期望多少字节。
        want: usize,
    },
    /// IO 错误。
    Io(String),
    /// 序列化失败。
    Serialize(String),
    /// 反序列化失败。
    Deserialize(String),
}

impl std::fmt::Display for FrameError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::TooLarge(n) => write!(f, "帧太大: {n} 字节（上限 {MAX_FRAME_LEN}）"),
            Self::TruncatedFrame { stage, got, want } => {
                write!(f, "★★★ 帧在{stage}阶段被截断：读到 {got}/{want} 字节")
            }
            Self::Io(e) => write!(f, "IO 错误: {e}"),
            Self::Serialize(e) => write!(f, "序列化失败: {e}"),
            Self::Deserialize(e) => write!(f, "反序列化失败: {e}"),
        }
    }
}

impl std::error::Error for FrameError {}

/* ────────────────────────────────────────────────────────────
 * 六、★★ 协议握手
 * ──────────────────────────────────────────────────────────── */

/// 检查对方发来的版本是否兼容。
///
/// 〔★ 为什么单独抽一个函数〕
/// 版本不匹配是**最常见的部署错误**（旧 runner + 新父进程）→
/// 必须有**明确的错误消息**（而不是「JSON 解析失败」那种含糊的信息）。
pub fn check_version(their: u8) -> Result<(), String> {
    if their == IPC_PROTOCOL_VERSION {
        Ok(())
    } else {
        Err(format!(
            "★★ IPC 协议版本不匹配：对方 {their}，我方 {} —— \
             通常是「旧 runner 配新主进程」（或反之）→ 需要重新物化 runner（H2 的版本化文件名会解决）",
            IPC_PROTOCOL_VERSION
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /* ── 常量 ── */

    #[test]
    fn max_frame_len_is_8mb() {
        assert_eq!(MAX_FRAME_LEN, 8 * 1024 * 1024, "照 codex framed_io.rs:14");
    }

    /* ── ★ base64 ── */

    #[test]
    fn base64_roundtrip_ascii() {
        for s in ["", "a", "ab", "abc", "abcd", "hello world"] {
            let enc = encode_bytes(s.as_bytes());
            let dec = decode_bytes(&enc).expect("解码应成功");
            assert_eq!(dec, s.as_bytes(), "往返失败: {s:?}");
        }
    }

    #[test]
    fn base64_known_vectors() {
        /* RFC 4648 的标准测试向量 */
        assert_eq!(encode_bytes(b""), "");
        assert_eq!(encode_bytes(b"f"), "Zg==");
        assert_eq!(encode_bytes(b"fo"), "Zm8=");
        assert_eq!(encode_bytes(b"foo"), "Zm9v");
        assert_eq!(encode_bytes(b"foob"), "Zm9vYg==");
        assert_eq!(encode_bytes(b"fooba"), "Zm9vYmE=");
        assert_eq!(encode_bytes(b"foobar"), "Zm9vYmFy");
    }

    #[test]
    fn base64_roundtrip_binary() {
        /* 任意字节（含 0x00 / 0xFF） */
        let data: Vec<u8> = (0u8..=255).collect();
        let enc = encode_bytes(&data);
        let dec = decode_bytes(&enc).expect("解码");
        assert_eq!(dec, data, "★★ 二进制往返必须无损");
    }

    #[test]
    fn base64_decode_rejects_bad_length() {
        assert!(decode_bytes("abc").is_err(), "★ 长度 3 不是 4 的倍数");
        assert!(decode_bytes("ab").is_err());
        assert!(decode_bytes("a").is_err());
    }

    #[test]
    fn base64_decode_rejects_bad_char() {
        assert!(decode_bytes("ab!d").is_err(), "★ 非法字符应报错");
        assert!(decode_bytes("ab d").is_err());
    }

    #[test]
    fn base64_decode_rejects_bad_padding() {
        /* padding 只能在位置 2/3 */
        assert!(decode_bytes("=abc").is_err(), "★★ padding 在位置 0 非法");
        assert!(decode_bytes("a=bc").is_err(), "★★ padding 在位置 1 非法");
    }

    /* ── ★★★ 帧往返 ── */

    #[test]
    fn frame_roundtrip_runner_event() {
        let msg = RunnerEvent::Output {
            payload: OutputPayload {
                data_b64: encode_bytes(b"hello"),
                stream: OutputStream::Stdout,
            },
        };

        let mut buf = Vec::new();
        write_frame(&mut buf, &msg).expect("写");

        let back: RunnerEvent = read_frame(buf.as_slice()).expect("读").expect("应有帧");
        assert_eq!(back, msg);
    }

    #[test]
    fn frame_roundtrip_parent_command() {
        let msg = ParentCommand::SpawnRequest {
            payload: SpawnRequest {
                command: vec!["cmd.exe".into(), "/c".into(), "ver".into()],
                cwd: std::path::PathBuf::from(r"C:\workspace"),
                env: std::collections::BTreeMap::new(),
                timeout_ms: Some(1000),
                tty: false,
                stdin_open: false,
                policy_name: "read-only".into(),
                writable_roots: vec![],
                network_enabled: false,
            },
        };

        let mut buf = Vec::new();
        write_frame(&mut buf, &msg).expect("写");

        let back: ParentCommand = read_frame(buf.as_slice()).expect("读").expect("应有帧");
        assert_eq!(back, msg);
    }

    #[test]
    fn frame_has_length_prefix() {
        /*
         * ★★ 帧格式必须是「4 字节小端长度 + JSON」。
         */
        let msg = RunnerEvent::Exit {
            payload: ExitPayload {
                exit_code: 0,
                timed_out: false,
            },
        };

        let mut buf = Vec::new();
        write_frame(&mut buf, &msg).expect("写");

        let len = u32::from_le_bytes(buf[..4].try_into().unwrap()) as usize;
        assert_eq!(len, buf.len() - 4, "★★ 前缀必须等于 payload 长度");
        assert_eq!(buf[4..].len(), len);
    }

    /* ── ★★★★★ 截断检测（对 codex 缺陷的修正）── */

    #[test]
    fn empty_stream_returns_none() {
        /* 真正的 EOF（一个字节都没读到）→ Ok(None) */
        let r: Result<Option<RunnerEvent>, FrameError> = read_frame(&[][..]);
        assert_eq!(r.expect("不该报错"), None, "★ 空流应返回 None");
    }

    #[test]
    fn truncated_length_prefix_is_error_not_eof() {
        /*
         * ★★★★★ 这是本项最重要的修正。
         *
         * 〔codex 的行为〕
         * 读到 1~3 字节后 EOF → `UnexpectedEof` → 当成 `Ok(None)` →
         * **静默丢弃那 1~3 字节**。
         *
         * 〔我方的行为〕
         * → `TruncatedFrame { stage: "长度前缀" }` 错误。
         */
        for n in 1..4 {
            let partial = vec![0x10u8; n];
            let r: Result<Option<RunnerEvent>, FrameError> = read_frame(partial.as_slice());

            match r {
                Err(FrameError::TruncatedFrame { stage, got, want }) => {
                    assert_eq!(stage, "长度前缀", "{n} 字节时阶段应是长度前缀");
                    assert_eq!(got, n);
                    assert_eq!(want, 4);
                }
                other => panic!("★★★ 读到 {n} 字节前缀应返回 TruncatedFrame，实际 {other:?}"),
            }
        }
    }

    #[test]
    fn truncated_payload_is_error_not_eof() {
        /*
         * ★★★ payload 截断也必须报错（不是 None）。
         */
        let msg = RunnerEvent::Output {
            payload: OutputPayload {
                data_b64: "aGVsbG8=".into(),
                stream: OutputStream::Stdout,
            },
        };
        let mut buf = Vec::new();
        write_frame(&mut buf, &msg).expect("写");

        /* 只留前 10 字节（前缀完整，payload 不完整） */
        let truncated = &buf[..10];
        let r: Result<Option<RunnerEvent>, FrameError> = read_frame(truncated);

        match r {
            Err(FrameError::TruncatedFrame { stage, got, want }) => {
                assert_eq!(stage, "payload");
                assert_eq!(got, 6, "应读到 6 字节 payload（10-4）");
                assert_eq!(want, buf.len() - 4);
            }
            other => panic!("★★★ payload 截断应返回 TruncatedFrame，实际 {other:?}"),
        }
    }

    #[test]
    fn truncated_frame_error_message_is_clear() {
        let e = FrameError::TruncatedFrame {
            stage: "长度前缀",
            got: 2,
            want: 4,
        };
        let s = e.to_string();
        assert!(s.contains("截断"), "错误信息应含「截断」，实际: {s}");
        assert!(s.contains("2/4"), "应显示字节数，实际: {s}");
    }

    /* ── ★★★ 长度上限（分配前检查）── */

    #[test]
    fn oversized_frame_is_rejected_before_allocation() {
        /*
         * ★★★ 攻击场景：帧前缀声明 0xFFFFFFFF 字节 →
         * 若不检查就分配 → OOM。
         */
        let mut buf = Vec::new();
        buf.extend_from_slice(&(MAX_FRAME_LEN as u32 + 1).to_le_bytes());
        /* 不提供 payload —— 若实现先分配，会 OOM；若先检查，会立即报错 */

        let r: Result<Option<RunnerEvent>, FrameError> = read_frame(buf.as_slice());
        match r {
            Err(FrameError::TooLarge(n)) => {
                assert_eq!(n, MAX_FRAME_LEN + 1);
            }
            other => panic!("★★★ 超大长度应在分配前被拒绝，实际 {other:?}"),
        }
    }

    #[test]
    fn huge_declared_length_does_not_allocate() {
        /*
         * ★★★ 验证「长度检查在分配之前」。
         *
         * 〔第一版用 0xFFFFFFFF（4GB）→ 破坏验证不稳定〕
         * 破坏场景③ 删除上限检查后 → 实现会真的 `vec![0u8; 4GB]` →
         * **可能 OOM / abort / 极慢（>180s）** → 破坏验证被判为「挂起」→
         * **间歇性失败**（实测：3 次运行中 1 次失败）。
         *
         * 〔改成有界的大长度〕
         * 用 `MAX_FRAME_LEN + 1`（8MB+1）：
         *   · 正确实现 → 立即 TooLarge（不分配）
         *   · 破坏后 → 分配 8MB+1（便宜），读 0 字节 → **TruncatedFrame**
         * → 断言「必须是 TooLarge」能稳定区分两者，且**不会 OOM**。
         *
         * 〔★ 局限：不能验证「真的没分配 4GB」〕
         * 但「不分配 8MB+1」已经证明了「检查在分配前」这个**逻辑顺序**。
         * → 4GB 的场景是同一逻辑的极端情况，不必真的跑。
         */
        let mut buf = Vec::new();
        buf.extend_from_slice(&(MAX_FRAME_LEN as u32 + 1).to_le_bytes());

        let start = std::time::Instant::now();
        let r: Result<Option<RunnerEvent>, FrameError> = read_frame(buf.as_slice());
        let elapsed = start.elapsed();

        assert!(
            matches!(r, Err(FrameError::TooLarge(_))),
            "★★★ 超过上限的声明长度必须报 TooLarge（不是 TruncatedFrame），实际 {r:?}"
        );
        assert!(
            elapsed.as_millis() < 500,
            "★★★ 应在分配前拒绝（耗时 {}ms）",
            elapsed.as_millis()
        );
    }

    #[test]
    fn write_rejects_oversized_payload() {
        /* 写端也要检查（不能写半帧） */
        #[derive(serde::Serialize)]
        struct Big {
            data: String,
        }
        let big = Big {
            data: "x".repeat(MAX_FRAME_LEN + 10),
        };

        let mut buf = Vec::new();
        let r = write_frame(&mut buf, &big);
        assert!(matches!(r, Err(FrameError::TooLarge(_))), "★ 写端应拒绝超大帧");
        assert!(buf.is_empty(), "★★ 拒绝时不该写任何字节（不留半帧）");
    }

    /* ── ★★ 版本检查 ── */

    #[test]
    fn version_check_accepts_same() {
        assert!(check_version(IPC_PROTOCOL_VERSION).is_ok());
    }

    #[test]
    fn version_check_rejects_different() {
        for v in [0u8, IPC_PROTOCOL_VERSION + 1, 6] {
            if v == IPC_PROTOCOL_VERSION {
                continue;
            }
            let r = check_version(v);
            assert!(r.is_err(), "★ 版本 {v} 应被拒");
            let msg = r.unwrap_err();
            assert!(msg.contains("不匹配"), "错误应说明不匹配: {msg}");
            assert!(msg.contains("物化"), "★ 应提示修复方式: {msg}");
        }
    }

    #[test]
    fn frame_version_accessor() {
        let f = Frame::Runner {
            version: 3,
            event: RunnerEvent::Exit {
                payload: ExitPayload {
                    exit_code: 0,
                    timed_out: false,
                },
            },
        };
        assert_eq!(f.version(), 3);
        assert!(!f.is_compatible(), "★ 版本 3 ≠ {IPC_PROTOCOL_VERSION}");
    }

    /* ── ★ 消息序列化形状 ── */

    #[test]
    fn messages_serialize_to_snake_case() {
        let msg = RunnerEvent::SpawnReady {
            payload: SpawnReady { process_id: 42 },
        };
        let j = serde_json::to_value(&msg).unwrap();
        assert_eq!(j["type"], "spawn_ready", "★ 应 snake_case");
        assert_eq!(j["payload"]["process_id"], 42);
    }

    #[test]
    fn error_stage_serializes_to_snake_case() {
        let msg = RunnerEvent::Error {
            payload: ErrorPayload {
                message: "boom".into(),
                stage: ErrorStage::SpawnChild,
                windows_error_code: Some(1312),
            },
        };
        let j = serde_json::to_value(&msg).unwrap();
        assert_eq!(j["type"], "error");
        assert_eq!(j["payload"]["stage"], "spawn_child");
        assert_eq!(j["payload"]["windows_error_code"], 1312);
    }

    #[test]
    fn error_stage_has_explanation() {
        for s in [
            ErrorStage::ReadSpawnRequest,
            ErrorStage::SpawnChild,
            ErrorStage::WriteSpawnReady,
        ] {
            assert!(!s.explain().is_empty());
        }
    }

    #[test]
    fn error_stage_explanations_differ() {
        /*
         * ★★★ 三种阶段的排查方向完全不同 → 解释必须不同。
         */
        let a = ErrorStage::ReadSpawnRequest.explain();
        let b = ErrorStage::SpawnChild.explain();
        let c = ErrorStage::WriteSpawnReady.explain();
        assert_ne!(a, b);
        assert_ne!(b, c);
        assert_ne!(a, c);
    }

    #[test]
    fn exit_payload_distinguishes_timeout() {
        /*
         * ★★ 超时被杀 → 退出码可能是任意值 →
         * 必须用 timed_out 区分「失败」与「超时」。
         */
        let normal = ExitPayload {
            exit_code: 1,
            timed_out: false,
        };
        let timeout = ExitPayload {
            exit_code: 1,
            timed_out: true,
        };
        assert_ne!(normal, timeout, "★★ timed_out 必须影响相等性");
    }

    #[test]
    fn output_stream_distinguishes_stdout_stderr() {
        assert_ne!(OutputStream::Stdout, OutputStream::Stderr);
        let j = serde_json::to_value(OutputStream::Stderr).unwrap();
        assert_eq!(j, "stderr");
    }

    #[test]
    fn multiple_frames_in_one_stream() {
        /*
         * ★★ 一个流里连续多个帧 → 应能依次读出。
         */
        let messages = vec![
            RunnerEvent::SpawnReady {
                payload: SpawnReady { process_id: 1 },
            },
            RunnerEvent::Output {
                payload: OutputPayload {
                    data_b64: encode_bytes(b"a"),
                    stream: OutputStream::Stdout,
                },
            },
            RunnerEvent::Exit {
                payload: ExitPayload {
                    exit_code: 0,
                    timed_out: false,
                },
            },
        ];

        let mut buf = Vec::new();
        for m in &messages {
            write_frame(&mut buf, m).expect("写");
        }

        let mut cursor = buf.as_slice();
        for expected in &messages {
            let got: RunnerEvent = read_frame(&mut cursor).expect("读").expect("应有帧");
            assert_eq!(&got, expected);
        }

        /* 读完后应为 EOF */
        let end: Option<RunnerEvent> = read_frame(&mut cursor).expect("不该报错");
        assert_eq!(end, None, "★ 读完后应是 EOF");
    }
}
