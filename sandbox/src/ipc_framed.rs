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

/* ────────────────────────────────────────────────────────────
 * 五、★★★★★ G10：等待「完整帧到达」（不消费数据）
 * ──────────────────────────────────────────────────────────── */

/// 帧头长度（4 字节小端 u32）。
///
/// 来源：codex `framed_io.rs:50`（`let mut len_buf = [0_u8; 4];`）
pub const FRAME_HEADER_LEN: usize = 4;

/// 轮询间隔（毫秒）。
///
/// 来源：codex `framed_io.rs:18`（`FRAME_POLL_INTERVAL = 5ms`）
///
/// 〔★ 5ms 的取舍〕
/// · 太小 → 忙等，浪费 CPU
/// · 太大 → 增加延迟
/// codex 选 5ms —— 对交互式 IPC 足够（人感知不到 5ms）。
pub const FRAME_POLL_INTERVAL_MS: u64 = 5;

/// ★★★★★ 帧完整性判定（**纯逻辑，可完整测试**）。
///
/// 来源：codex `framed_io.rs:69-80`
///
/// # 输入
/// - `header`: `PeekNamedPipe` 读到的前 4 字节
/// - `header_bytes_read`: 实际读到的字节数
/// - `total_available`: 管道里总共可用的字节数
/// - `max_frame_len`: 单帧上限
///
/// # 返回
/// - `Ok(true)`：完整帧已到达 → 可以安全 `read_frame`
/// - `Ok(false)`：还没完整 → 继续等
/// - `Err`：帧头声明长度非法（超过上限）
///
/// # ★★★ codex 的三步判定（逐行对照 `:69-80`）
/// ```text
/// if bytes_read == len_buf.len() {                      // :69 —— 头读满 4 字节
///     let frame_len = u32::from_le_bytes(len_buf);      // :70
///     if frame_len > MAX_FRAME_LEN { return Err(...) }  // :71-76 —— 拒绝超长
///     if total_available >= len_buf.len() + frame_len { // :77
///         return Ok(());                                // :78 —— 完整
///     }
/// }
/// ```
///
/// 〔★★★★★ 为什么必须判 `total_available >= 4 + frame_len`〕
/// 只看「头读满了」不够 —— 长度头到了但 **payload 还没来** →
/// 若此时就 `read_frame` → `read_exact(payload)` 会**阻塞** →
/// **这正是本函数要消除的问题。**
pub fn frame_is_complete(
    header: &[u8; FRAME_HEADER_LEN],
    header_bytes_read: u32,
    total_available: u32,
    max_frame_len: usize,
) -> Result<bool, String> {
    /* ① 头没读满 4 字节 → 还没完整 */
    if header_bytes_read < FRAME_HEADER_LEN as u32 {
        return Ok(false);
    }

    /* ② 解析长度（小端） */
    let frame_len = u32::from_le_bytes(*header) as usize;

    /* ③ ★★★ 拒绝超长帧（照 codex `:71-76`） */
    if frame_len > max_frame_len {
        return Err(format!(
            "帧声明长度 {frame_len} 超过上限 {max_frame_len}"
        ));
    }

    /* ④ ★★★★★ 完整 = 头 + payload 都在 */
    Ok((total_available as usize) >= FRAME_HEADER_LEN + frame_len)
}
/// `ERROR_BROKEN_PIPE`（109）—— 管道的**另一端已关闭**。
///
/// 〔★★★★★ 为什么必须有这个常量（IPC-client-8 实测发现的缺陷）〕
/// 原实现把 `PeekNamedPipe` 的失败压成 `String` ->
/// 上层只能**字符串匹配**识别 109 -> **不严谨**（错误信息格式变了就失效）。
/// **→ 改成携带错误码的 [`PeekError`]。**
pub const ERROR_BROKEN_PIPE: u32 = 109;

/// 窥视失败的原因。
///
/// 来源：codex `framed_io.rs:66`（`return Err(io::Error::last_os_error());`）
///
/// 〔★★★★★ 为什么不用 `String`（这是 IPC-client-8 发现的缺陷 D）〕
/// `PeekNamedPipe` 的失败**有明确的 Win32 错误码**（109 / 232 / ...）->
/// 若压成 `String` -> 上层只能**字符串匹配**：
/// ```rust
/// msg.contains(&ERROR_BROKEN_PIPE.to_string())   // ← 脆弱
/// ```
/// **→ 必须保留错误码，用类型区分。**
///
/// 〔★★ 为什么保留 `Other(String)` 变体〕
/// mock backend（测试用）没有真实 Win32 错误码 ->
/// 需要一个「非 OS 原因」的变体 -> 否则测试无法造各种失败场景。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PeekError {
    /// ★ 真实的 Win32 错误码（来自 `GetLastError`）。
    Win32(u32),
    /// 非 OS 原因（mock backend / 内部逻辑）。
    Other(String),
}

impl PeekError {
    /// ★★★★★ 是否「管道另一端已关闭」。
    ///
    /// 〔★★★★ 为什么这是**语义**判断而不是字符串匹配〕
    /// 调用方据此决定是否重试：
    /// · 对端关闭 -> **不该重试**
    /// · 其它错误 -> 环境问题
    /// **→ 用错误码判断，稳定可靠。**
    pub fn is_broken_pipe(&self) -> bool {
        matches!(self, Self::Win32(code) if *code == ERROR_BROKEN_PIPE)
    }

    /// Win32 错误码（若有）。
    pub fn win32_code(&self) -> Option<u32> {
        match self {
            Self::Win32(code) => Some(*code),
            Self::Other(_) => None,
        }
    }

    pub fn explain(&self) -> String {
        match self {
            Self::Win32(ERROR_BROKEN_PIPE) => {
                "★★★★ 管道另一端已关闭（ERROR_BROKEN_PIPE 109）".to_string()
            }
            Self::Win32(code) => format!("窥视管道失败: Win32 {code}"),
            Self::Other(reason) => format!("窥视管道失败: {reason}"),
        }
    }
}

impl From<u32> for PeekError {
    fn from(code: u32) -> Self {
        Self::Win32(code)
    }
}

impl std::fmt::Display for PeekError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.explain())
    }
}

impl std::error::Error for PeekError {}


/// 窥视后端（可注入，便于测试）。
///
/// 〔★★ 为什么用 trait〕
/// `PeekNamedPipe` 需要**真实管道句柄** ——
/// 抽象后「轮询 + 超时 + 帧判定」的编排可完整测试。
pub trait PeekBackend {
    /// 窥视管道：读前 `buf.len()` 字节（**不消费**），返回 `(已读, 总可用)`。
    ///
    /// 来源：codex `framed_io.rs:56-64`（`PeekNamedPipe` 的三个输出参数）
    fn peek(&mut self, buf: &mut [u8]) -> Result<(u32, u32), PeekError>;
}

/// 等待结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WaitOutcome {
    /// 完整帧已到达。
    Complete,
    /// 超时（帧一直不完整）。
    TimedOut { waited_ms: u64 },
}

impl WaitOutcome {
    pub fn is_complete(&self) -> bool {
        matches!(self, Self::Complete)
    }
}
/// `wait_for_complete_frame` 的失败原因。
///
/// 〔★★★★ 为什么需要独立的错误类型〕
/// 该函数有两个不同的失败来源：
/// · **窥视失败**（管道错误，带 Win32 码）
/// · **帧头非法**（对端发来畸形帧，纯语义错误）
/// **→ 合并成 `String` 会丢失「是哪种」-> 调用方无法区分环境问题与协议问题。**
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WaitError {
    /// 窥视失败（管道错误）。
    Peek(PeekError),
    /// 帧头声明长度非法（对端协议问题）。
    BadFrame(String),
}

impl From<PeekError> for WaitError {
    fn from(e: PeekError) -> Self {
        Self::Peek(e)
    }
}

impl WaitError {
    pub fn explain(&self) -> String {
        match self {
            Self::Peek(e) => e.explain(),
            Self::BadFrame(s) => format!("帧头非法: {s}"),
        }
    }
}

impl std::fmt::Display for WaitError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.explain())
    }
}

impl std::error::Error for WaitError {}


/// ★★★★★ 等待「完整帧到达」（照 codex `framed_io.rs:49`）。
///
/// 〔★★★ 为什么要循环轮询〕
/// 对端是**分步写**的（先写 4 字节头，再写 payload）→
/// 一次窥视很可能只看到头 → 必须**反复窥视直到完整或超时**。
///
/// # ★★ 为什么用 `Instant` 而不是 `Duration`
/// 用 `Duration` 的话每轮都要重新减 → 累积误差；
/// 用 `Instant` 算 `deadline - now` → **精确**。
/// （codex `:82` 也是 `deadline.saturating_duration_since(Instant::now())`。）
pub fn wait_for_complete_frame(
    backend: &mut dyn PeekBackend,
    deadline: std::time::Instant,
    max_frame_len: usize,
) -> Result<WaitOutcome, WaitError> {
    let start = std::time::Instant::now();
    let mut header = [0u8; FRAME_HEADER_LEN];

    loop {
        /* ① 窥视 */
        let (bytes_read, total_available) = backend.peek(&mut header)?;

        /* ② ★ 判定 */
        match frame_is_complete(&header, bytes_read, total_available, max_frame_len) {
            Ok(true) => return Ok(WaitOutcome::Complete),
            Ok(false) => { /* 继续等 */ }
            /*
             * ★★★ 帧头非法（超长）→ **立即报错，不继续等**。
             *
             * 〔为什么不能等〕这个长度永远不可能合法 →
             * 继续等只会浪费到超时 → 且掩盖了「对端发来畸形帧」这个真实问题。
             */
            Err(e) => return Err(WaitError::BadFrame(e)),
        }

        /* ③ 算剩余时间（照 codex `:82`） */
        let remaining = deadline.saturating_duration_since(std::time::Instant::now());

        if remaining.is_zero() {
            return Ok(WaitOutcome::TimedOut {
                waited_ms: start.elapsed().as_millis() as u64,
            });
        }

        /*
         * ④ 睡 `min(remaining, 5ms)`（照 codex `:89`）。
         *
         * 〔★ 为什么要 `min`〕若剩余时间只剩 1ms，
         * 睡 5ms 会**超过 deadline** → 用 `min` 保证不越界。
         */
        std::thread::sleep(
            remaining.min(std::time::Duration::from_millis(FRAME_POLL_INTERVAL_MS)),
        );
    }
}

/* ────────────────────────────────────────────────────────────
 * 六、★★★★★ 真实的 `PeekNamedPipe` 后端
 * ──────────────────────────────────────────────────────────── */

/// 基于 `PeekNamedPipe` 的真实后端。
///
/// 来源：codex `framed_io.rs:49-91`
pub struct PipePeekBackend {
    handle: windows::Win32::Foundation::HANDLE,
}

impl PipePeekBackend {
    /// 用原始句柄构造。
    ///
    /// # Safety
    /// `handle` 必须是有效管道句柄，且在 backend 存活期间不被关闭。
    pub unsafe fn new(handle: windows::Win32::Foundation::HANDLE) -> Self {
        Self { handle }
    }
}

impl PeekBackend for PipePeekBackend {
    fn peek(&mut self, buf: &mut [u8]) -> Result<(u32, u32), PeekError> {
        use windows::Win32::System::Pipes::PeekNamedPipe;

        let mut bytes_read: u32 = 0;
        let mut total_available: u32 = 0;

        /*
         * ★★★ `PeekNamedPipe` 是**窥视** ——
         * 把数据复制到 `buf` 但**不消费** → 后续 `read_frame` 还能读。
         *
         * 〔参数（照 codex `:56-64`）〕
         * · `hnamedpipe` —— 管道句柄
         * · `lpbuffer` —— 输出缓冲
         * · `nbuffersize` —— 缓冲大小
         * · `lpbytesread` —— 实际读到的字节数
         * · `lptotalbytesavail` —— 管道里总可用字节数
         * · `lpbytesleftthismessage` —— 消息模式剩余（不用）
         */
        let r = unsafe {
            PeekNamedPipe(
                self.handle,
                Some(buf.as_mut_ptr() as *mut std::ffi::c_void),
                buf.len() as u32,
                Some(&mut bytes_read),
                Some(&mut total_available),
                None,
            )
        };

        if r.is_err() {
            let e = unsafe { windows::Win32::Foundation::GetLastError() };
            /*
             * ★★★★★ 保留**错误码**（缺陷 D 的修复）。
             *
             * 〔★★★★ 修复前〕`return Err(format!("PeekNamedPipe 失败: Win32 {}", e.0));` ->
             * 上层只能字符串匹配 "109" 判断「对端关闭」-> **脆弱**。
             * → 现在返回 `PeekError::Win32(e.0)`，上层用 `is_broken_pipe()` 判断。
             */
            return Err(PeekError::Win32(e.0));
        }

        Ok((bytes_read, total_available))
    }
}

/* ────────────────────────────────────────────────────────────
 * 七、★★★★★ G10-wire：把「等完整帧 → 读帧」钉成一个函数
 * ──────────────────────────────────────────────────────────── */

/// 读帧失败的原因（区分「超时」与「协议错误」）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReadReadyError {
    /// ★ 等不到完整帧 → 超时（对端没发 / 发了一半就停了）。
    WaitTimeout { waited_ms: u64 },
    /// 窥视失败（管道错误，**带 Win32 码**）。
    Peek(PeekError),
    /// 帧头声明长度非法（超长）。
    BadFrame(String),
    /// 读帧失败（截断 / JSON / IO）。
    Frame(String),
}

impl ReadReadyError {
    pub fn is_timeout(&self) -> bool {
        matches!(self, Self::WaitTimeout { .. })
    }

    pub fn explain(&self) -> String {
        match self {
            Self::WaitTimeout { waited_ms } => {
                format!("等待完整 IPC 帧超时（{waited_ms} ms）—— 对端可能已崩溃或只写了一半")
            }
            Self::Peek(e) => format!("窥视管道失败: {e}"),
            Self::BadFrame(e) => format!("帧头非法: {e}"),
            Self::Frame(e) => format!("读帧失败: {e}"),
        }
    }
}

/// ★★★★★ 等「完整帧到达」后再读 —— **把两步钉在一起**。
///
/// 来源：codex `elevated/runner_client.rs:195-209`（`read_spawn_ready`）
/// ```rust
/// wait_for_complete_frame(&self.pipe_read, Instant::now() + TIMEOUT)   // ① 先等
///     .context("wait for runner spawn_ready")?;
/// let msg = read_frame(&mut self.pipe_read)?                          // ② 再读
///     .ok_or_else(|| anyhow!("runner pipe closed before spawn_ready"))?;
/// ```
///
/// # ★★★★★ 为什么必须提供一个**组合**函数（G10-wire 的核心）
/// 原来 `wait_for_complete_frame` 和 `read_frame` 是**两个独立函数** →
/// 调用方完全可以只用 `read_frame` →
/// **对端只写一半时永久阻塞**（这正是 `wait_for_complete_frame` 要消除的问题）。
///
/// **→ 把两步钉成一个函数：调用方**无法**跳过等待。**
///
/// 〔★★ 这是「用 API 形状防止误用」的做法〕
/// 与 A10 的 `HelperLookup`（结构上禁止 PATH 兜底）是同一个思路。
///
/// # 参数
/// - `backend`: 窥视后端（真实用 `PipePeekBackend`）
/// - `reader`: 读端（真实用同一个管道的读端 File）
/// - `deadline`: 绝对截止时间
/// - `max_frame_len`: 单帧上限
///
/// # ★★★ 为什么 backend 和 reader 要分开传
/// `PeekNamedPipe` 需要**句柄**；`read_frame` 需要 `Read` ——
/// 二者指向**同一个管道**，但类型不同（`HANDLE` vs `File`）→
/// 用两个参数表达「同一个管道的两种视图」。
///
/// 〔★ 若传成两个不同管道 → 窥视看到的和读到的不是一回事 →
/// 这正是 codex `runner_client.rs` 里 `pipe_read` 同时用于两者的原因。〕
pub fn read_frame_when_ready<R: Read, T: for<'de> Deserialize<'de>>(
    backend: &mut dyn PeekBackend,
    reader: R,
    deadline: std::time::Instant,
    max_frame_len: usize,
) -> Result<Option<T>, ReadReadyError> {
    /* ① ★★★★★ 先等完整帧（不能跳过这一步） */
    match wait_for_complete_frame(backend, deadline, max_frame_len) {
        Ok(WaitOutcome::Complete) => { /* 可以安全读了 */ }
        Ok(WaitOutcome::TimedOut { waited_ms }) => {
            return Err(ReadReadyError::WaitTimeout { waited_ms });
        }
        Err(e) => {
            /*
             * ★★★★★ 用**模式匹配**区分两类失败。
             *
             * 〔★★★★ 修复前（缺陷 D 的第二个实例）〕
             * ```rust
             * if e.starts_with("帧声明长度") { ... }   // ← 字符串匹配，脆弱
             * ```
             * 若错误信息的措辞变了 -> **分类静默失效** ->
             * 帧头非法被当成窥视失败 -> 调用方误以为「环境问题可重试」。
             *
             * 〔★★ 现在〕`WaitError::BadFrame` / `WaitError::Peek` 是**类型**上的区分 ->
             * 不可能误判。
             */
            /*
             * 〔★ 注意：这里必须 `return` ——
             * 外层 match 的其它分支都是 `return`，而本分支的 match 是表达式 ->
             * 若不 return，会与外层 match 的类型冲突。
             */
            return match e {
                WaitError::BadFrame(s) => Err(ReadReadyError::BadFrame(s)),
                WaitError::Peek(e) => Err(ReadReadyError::Peek(e)),
            };
        }
    }

    /* ② 再读（此时保证不会因为帧不完整而阻塞） */
    read_frame(reader).map_err(|e| ReadReadyError::Frame(format!("{e:?}")))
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

    /* ────────────────────────────────────────────────────────────
     * ★★★★★ G10：帧完整性判定（纯逻辑）
     * ──────────────────────────────────────────────────────────── */

    #[test]
    fn frame_incomplete_when_header_short() {
        /*
         * ★★★ 头没读满 4 字节 → 还没完整（不管 total_available 多大）。
         */
        let header = [0u8; 4];
        assert_eq!(
            frame_is_complete(&header, 0, 100, MAX_FRAME_LEN),
            Ok(false),
            "★★ 0 字节头 → 不完整"
        );
        assert_eq!(
            frame_is_complete(&header, 3, 100, MAX_FRAME_LEN),
            Ok(false),
            "★★ 3 字节头 → 不完整"
        );
    }

    #[test]
    fn frame_complete_when_header_and_payload_present() {
        /*
         * ★★★★★ 核心：头 + payload 都在 → 完整。
         */
        let payload_len: u32 = 10;
        let header = payload_len.to_le_bytes();
        assert_eq!(
            frame_is_complete(&header, 4, 4 + payload_len, MAX_FRAME_LEN),
            Ok(true),
            "★★★★★ 头+payload 都在 → 完整"
        );
    }

    #[test]
    fn frame_incomplete_when_payload_missing() {
        /*
         * ★★★★★ 本项最关键的场景（也是函数存在的理由）：
         * **头到了但 payload 没来** → 不完整 → 不能 `read_frame`。
         *
         * 〔若不判这一条〕`read_exact(payload)` 会**永久阻塞**。
         */
        let payload_len: u32 = 100;
        let header = payload_len.to_le_bytes();
        assert_eq!(
            frame_is_complete(&header, 4, 4, MAX_FRAME_LEN),
            Ok(false),
            "★★★★★ 只有头、payload 未到 → 不完整"
        );
        /* 差一个字节也不完整 */
        assert_eq!(
            frame_is_complete(&header, 4, 3 + payload_len, MAX_FRAME_LEN),
            Ok(false),
            "★★★★ 差 1 字节仍不完整"
        );
    }

    #[test]
    fn frame_with_zero_payload_is_complete_with_header_only() {
        /*
         * ★★ 边界：payload_len = 0 → 只要头到了就完整。
         */
        let header = 0u32.to_le_bytes();
        assert_eq!(
            frame_is_complete(&header, 4, 4, MAX_FRAME_LEN),
            Ok(true),
            "★ 零长 payload 只需头"
        );
    }

    #[test]
    fn frame_rejects_oversized_len() {
        /*
         * ★★★★★ 超长帧必须**立即报错**（不是等）。
         *
         * 〔为什么〕这个长度永远不可能合法 → 继续等只会浪费到超时。
         */
        let huge: u32 = (MAX_FRAME_LEN as u32) + 1;
        let header = huge.to_le_bytes();
        let r = frame_is_complete(&header, 4, huge, MAX_FRAME_LEN);
        assert!(r.is_err(), "★★★★★ 超长帧必须报错");
        assert!(
            r.unwrap_err().contains("超过上限"),
            "★★ 错误应说明超限"
        );
    }

    #[test]
    fn frame_accepts_exactly_max_len() {
        /* ★★ 边界：恰好等于上限 → 允许（不是超限）。 */
        let max: u32 = MAX_FRAME_LEN as u32;
        let header = max.to_le_bytes();
        assert_eq!(
            frame_is_complete(&header, 4, 4 + max, MAX_FRAME_LEN),
            Ok(true),
            "★ 恰好等于上限应允许"
        );
    }

    #[test]
    fn frame_len_is_little_endian() {
        /*
         * ★★★ 长度必须是**小端**（照 codex `:70` 的 `u32::from_le_bytes`）。
         *
         * 〔怎么测〕构造一个「大端读写会得到不同值」的字节序列。
         */
        let value: u32 = 1; /* 小端 = [1,0,0,0]；大端 = [0,0,0,1] */
        let header = value.to_le_bytes();
        assert_eq!(header, [1, 0, 0, 0], "★ to_le_bytes 应是 [1,0,0,0]");
        assert_eq!(
            frame_is_complete(&header, 4, 4 + 1, MAX_FRAME_LEN),
            Ok(true),
            "★★ 小端解析应为 1 → 5 字节完整"
        );

        /* 若误按大端解析 → 会得到 16777216（超限）→ 报错 */
        let big_endian_bytes = value.to_be_bytes();
        let r = frame_is_complete(&big_endian_bytes, 4, 100, MAX_FRAME_LEN);
        assert!(
            r.is_err(),
            "★★★★ 若按大端解析会误判为超长 → 证明必须小端"
        );
    }

    /* ── ★★★★★ 轮询编排（Mock 后端）── */

    /// 可控的窥视后端。
    ///
    /// 〔★★★ 修正记录〕
    /// 第一版用二元组 `(bytes_read, total_available)`，并**从 avail 反推声明长度**：
    /// ```text
    /// let len = avail.saturating_sub(4);
    /// ```
    /// 〔bug〕序列项 `(4, 4)` → `len = 0` → 写成「完整帧，0 字节 payload」→
    /// 提前返回 → `wait_polls_until_frame_complete` 只轮询 3 次（预期 4 次）。
    ///
    /// 〔修法〕改成**三元组** `(bytes_read, total_available, declared_len)` ——
    /// 显式指定头里声明的长度，不再反推。
    struct MockPeek {
        /// 每次窥视返回的 (bytes_read, total_available, declared_len)。
        seq: std::collections::VecDeque<(u32, u32, u32)>,
        /// 实际调用次数。
        calls: u32,
        /// 是否要返回错误。
        fail: bool,
    }

    impl MockPeek {
        fn new(seq: Vec<(u32, u32, u32)>) -> Self {
            Self {
                seq: seq.into_iter().collect(),
                calls: 0,
                fail: false,
            }
        }
        fn failing() -> Self {
            Self {
                seq: std::collections::VecDeque::new(),
                calls: 0,
                fail: true,
            }
        }
    }

    impl PeekBackend for MockPeek {
        fn peek(&mut self, buf: &mut [u8]) -> Result<(u32, u32), PeekError> {
            self.calls += 1;
            if self.fail {
                return Err(PeekError::Other("peek 失败".to_string()));
            }
            match self.seq.pop_front() {
                Some((read, avail, declared_len)) => {
                    /* ★ 显式填头（只有 read >= 4 时才真的写了 4 字节） */
                    if read >= 4 {
                        buf[..4].copy_from_slice(&declared_len.to_le_bytes());
                    }
                    Ok((read, avail))
                }
                /* 序列耗尽 → 一直返回「没数据」（模拟超时） */
                None => Ok((0, 0)),
            }
        }
    }

    #[test]
    fn wait_returns_complete_when_frame_ready_immediately() {
        /* ★★★ 第一次窥视就看到完整帧 → 立即返回（只调一次）。 */
        let mut b = MockPeek::new(vec![(4, 4 + 10, 10)]);
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(1);

        let r = wait_for_complete_frame(&mut b, deadline, MAX_FRAME_LEN).expect("应成功");
        assert_eq!(r, WaitOutcome::Complete, "★★★ 应立即完整");
        assert_eq!(b.calls, 1, "★★ 只该窥视一次");
    }

    #[test]
    fn wait_polls_until_frame_complete() {
        /*
         * ★★★★★ 核心场景：先只有头（不完整）→ 后来 payload 到了 → 完整。
         */
        let mut b = MockPeek::new(vec![
            (0, 0, 10),      /* 第一次：什么都没有 */
            (2, 2, 10),      /* 第二次：头只有 2 字节 */
            (4, 4, 10),      /* 第三次：头满了（声明 10），payload 没来 → 不完整 */
            (4, 4 + 10, 10), /* 第四次：完整 */
        ]);
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);

        let r = wait_for_complete_frame(&mut b, deadline, MAX_FRAME_LEN).expect("应成功");
        assert_eq!(r, WaitOutcome::Complete);
        assert_eq!(b.calls, 4, "★★★ 应轮询 4 次");
    }

    #[test]
    fn wait_times_out_when_frame_never_completes() {
        /*
         * ★★★★ 帧永远不完整 → 超时（不是永久阻塞）。
         *
         * 〔本测试用 50ms deadline + 序列耗尽（一直返回 (0,0)）〕
         */
        let mut b = MockPeek::new(vec![]); /* 序列空 → 一直 (0,0) */
        let deadline = std::time::Instant::now() + std::time::Duration::from_millis(50);

        let r = wait_for_complete_frame(&mut b, deadline, MAX_FRAME_LEN).expect("应返回超时");
        assert!(
            !r.is_complete(),
            "★★★★ 应超时而不是永久阻塞: {r:?}"
        );
        match r {
            WaitOutcome::TimedOut { waited_ms } => {
                assert!(waited_ms >= 40, "★★ 应等了至少 40ms，实际 {waited_ms}");
            }
            _ => panic!("应为 TimedOut"),
        }
    }

    #[test]
    fn wait_keeps_polling_not_busy_wait() {
        /*
         * ★★★ 超时期间应该**多次**窥视（轮询），而不是一次就放弃。
         *
         * 〔怎么判断〕50ms / 5ms 间隔 ≈ 10 次 → 断言至少 5 次。
         */
        let mut b = MockPeek::new(vec![]);
        let deadline = std::time::Instant::now() + std::time::Duration::from_millis(50);

        let _ = wait_for_complete_frame(&mut b, deadline, MAX_FRAME_LEN);
        assert!(
            b.calls >= 5,
            "★★★ 50ms/5ms ≈ 10 次轮询，实际 {} 次",
            b.calls
        );
    }

    #[test]
    fn wait_propagates_peek_error() {
        /* ★★ 窥视本身失败 → 立即报错（不继续等）。 */
        let mut b = MockPeek::failing();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(1);

        let r = wait_for_complete_frame(&mut b, deadline, MAX_FRAME_LEN);
        assert!(r.is_err(), "★★ 窥视失败应报错");
        /*
         * ★★★ 用**模式匹配**断言（不是字符串 contains）——
         * 与缺陷 D 的修复保持一致。
         */
        match r.unwrap_err() {
            WaitError::Peek(PeekError::Other(s)) => {
                assert!(s.contains("peek 失败"), "★★ 应保留原因: {s}");
            }
            other => panic!("★★★ 应 Peek(Other)，实际 {other:?}"),
        }
        assert_eq!(b.calls, 1, "★★★ 报错后不该继续窥视");
    }

    #[test]
    fn wait_rejects_oversized_frame_immediately() {
        /*
         * ★★★★★ 超长帧 → **立即报错**，不是等到超时。
         */
        let huge = MAX_FRAME_LEN + 1; /* usize */
        let mut b = MockPeek::new(vec![(4, (4 + huge) as u32, huge as u32)]);
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);

        let r = wait_for_complete_frame(&mut b, deadline, MAX_FRAME_LEN);
        assert!(r.is_err(), "★★★★★ 超长帧必须立即报错");
        assert_eq!(b.calls, 1, "★★★ 只该窥视一次（立即报错）");
    }

    #[test]
    fn wait_with_zero_deadline_times_out_immediately() {
        /* ★★ deadline 已过 → 第一次窥视后立刻超时。 */
        let mut b = MockPeek::new(vec![(0, 0, 0)]);
        let deadline = std::time::Instant::now(); /* 已经到期 */

        let r = wait_for_complete_frame(&mut b, deadline, MAX_FRAME_LEN).expect("应成功调用");
        assert!(!r.is_complete());
    }

    #[test]
    fn frame_header_len_is_four() {
        assert_eq!(FRAME_HEADER_LEN, 4, "★ 照 codex framed_io.rs:50");
    }

    #[test]
    fn frame_poll_interval_is_five_ms() {
        assert_eq!(FRAME_POLL_INTERVAL_MS, 5, "★ 照 codex framed_io.rs:18");
    }

    /* ────────────────────────────────────────────────────────────
     * ★★★★★ 真实管道（PeekNamedPipe 真实执行）
     * ──────────────────────────────────────────────────────────── */

    /// 创建一对匿名管道，返回 (读端, 写端)。
    ///
    /// 〔★★ 为什么可以用匿名管道〕
    /// `PeekNamedPipe` 对**匿名管道**也有效（不只命名管道）→
    /// 不需要创建命名管道 → **本环境可真实执行**。
    fn make_pipe() -> (std::fs::File, std::fs::File) {
        use std::os::windows::io::FromRawHandle;
        use windows::Win32::Foundation::HANDLE;
        use windows::Win32::System::Pipes::CreatePipe;

        let mut read_handle = HANDLE::default();
        let mut write_handle = HANDLE::default();

        unsafe {
            CreatePipe(&mut read_handle, &mut write_handle, None, 0)
                .expect("CreatePipe 应成功");
        }

        unsafe {
            (
                std::fs::File::from_raw_handle(read_handle.0 as _),
                std::fs::File::from_raw_handle(write_handle.0 as _),
            )
        }
    }

    fn pipe_handle(f: &std::fs::File) -> windows::Win32::Foundation::HANDLE {
        use std::os::windows::io::AsRawHandle;
        unsafe {
            windows::Win32::Foundation::HANDLE(f.as_raw_handle() as *mut std::ffi::c_void)
        }
    }

    #[test]
    fn real_peek_detects_complete_frame() {
        /*
         * ★★★★★ 真实执行：写一个完整帧 → 窥视应报「完整」。
         *
         * 〔★ 本测试不需要提权〕`CreatePipe` / `PeekNamedPipe` 都是普通 API。
         */
        use std::io::Write;

        let (mut read_end, mut write_end) = make_pipe();

        /* 写一个完整帧：长度头 + payload */
        let payload = b"hello";
        let mut frame = Vec::new();
        frame.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        frame.extend_from_slice(payload);
        write_end.write_all(&frame).expect("写管道");
        write_end.flush().expect("flush");

        let mut backend = unsafe { PipePeekBackend::new(pipe_handle(&read_end)) };
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(1);

        let r = wait_for_complete_frame(&mut backend, deadline, MAX_FRAME_LEN);
        assert!(
            r.is_ok(),
            "★★★★★ PeekNamedPipe 真实执行应成功: {r:?}"
        );
        assert_eq!(r.unwrap(), WaitOutcome::Complete, "★★★★★ 应报告完整");

        /* ★★★ 关键：窥视**不消费** → 数据还在 */
        let mut buf = [0u8; 9];
        use std::io::Read;
        read_end.read_exact(&mut buf).expect("数据应还在（窥视不消费）");
        assert_eq!(&buf[..4], &(payload.len() as u32).to_le_bytes());
        assert_eq!(&buf[4..], payload);
    }

    #[test]
    fn real_peek_reports_incomplete_for_header_only() {
        /*
         * ★★★★★ 真实执行：只写长度头 → 应报「不完整」→ 超时。
         *
         * 〔这是本函数存在的理由：若不判，read_frame 会永久阻塞〕
         */
        use std::io::Write;

        let (read_end, mut write_end) = make_pipe();

        /* 只写头（声明 100 字节 payload，但只写头） */
        write_end.write_all(&100u32.to_le_bytes()).expect("写头");
        write_end.flush().expect("flush");

        let mut backend = unsafe { PipePeekBackend::new(pipe_handle(&read_end)) };
        let deadline = std::time::Instant::now() + std::time::Duration::from_millis(50);

        let r = wait_for_complete_frame(&mut backend, deadline, MAX_FRAME_LEN).expect("应返回超时");
        assert!(
            !r.is_complete(),
            "★★★★★ 只有头时不该报告完整: {r:?}"
        );
    }

    #[test]
    fn real_peek_on_empty_pipe_reports_zero() {
        /* ★★ 空管道 → bytes_read = 0 / total = 0。 */
        let (read_end, _write_end) = make_pipe();

        let mut backend = unsafe { PipePeekBackend::new(pipe_handle(&read_end)) };
        let mut buf = [0u8; 4];
        let (read, avail) = backend.peek(&mut buf).expect("窥视应成功");

        assert_eq!(read, 0, "★★ 空管道读到 0 字节");
        assert_eq!(avail, 0, "★★ 空管道可用 0 字节");
    }


    /* ────────────────────────────────────────────────────────────
     * ★★★★★ G10-wire：read_frame_when_ready（等帧 + 读帧钉在一起）
     * ──────────────────────────────────────────────────────────── */

    #[test]
    fn when_ready_reads_frame_after_wait() {
        /*
         * ★★★★★ 核心：先等完整帧 → 再读 → 得到消息。
         *
         * 〔用 Mock peek + 内存 reader〕
         * Mock 声明「完整帧已到」→ read_frame 从内存读到。
         */
        use std::io::Write;

        /* 造一个完整帧 */
        let msg = RunnerEvent::Exit {
            payload: ExitPayload { exit_code: 0, timed_out: false },
        };
        let mut buf = Vec::new();
        write_frame(&mut buf, &msg).expect("写帧");

        let frame_len = buf.len() - 4;
        let mut backend = MockPeek::new(vec![(4, buf.len() as u32, frame_len as u32)]);

        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(1);
        let r: Result<Option<RunnerEvent>, ReadReadyError> =
            read_frame_when_ready(&mut backend, buf.as_slice(), deadline, MAX_FRAME_LEN);

        assert!(r.is_ok(), "★★★★★ 应成功读到: {r:?}");
        assert!(r.unwrap().is_some(), "★★ 应有消息");
        assert_eq!(backend.calls, 1, "★★ 只该窥视一次");
    }

    #[test]
    fn when_ready_returns_timeout_when_frame_incomplete() {
        /*
         * ★★★★★ 关键的**安全属性**：
         * 帧不完整 → **超时返回**，而不是去 read_frame（那会永久阻塞）。
         *
         * 〔怎么证明「没去读」〕
         * 用一个**空 reader** —— 若代码真去读了，read_frame 会返回 Ok(None)（EOF）→
         * 结果会是 Ok(None) 而不是 Err(WaitTimeout)。
         */
        /* Mock：头读满（声明 100 字节）但只有 4 字节可用 → 不完整 */
        let mut backend = MockPeek::new(vec![(4, 4, 100)]);

        let deadline = std::time::Instant::now() + std::time::Duration::from_millis(50);
        let r: Result<Option<RunnerEvent>, ReadReadyError> =
            read_frame_when_ready(&mut backend, &[][..], deadline, MAX_FRAME_LEN);

        match r {
            Err(ReadReadyError::WaitTimeout { .. }) => { /* ★ 期望 */ }
            other => panic!("★★★★★ 应 WaitTimeout（不能去读帧），实际 {other:?}"),
        }
    }

    #[test]
    fn when_ready_propagates_peek_error() {
        /* ★★ 窥视失败 → 立即报错，不尝试读帧。 */
        let mut backend = MockPeek::failing();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(1);

        let r: Result<Option<RunnerEvent>, ReadReadyError> =
            read_frame_when_ready(&mut backend, &[][..], deadline, MAX_FRAME_LEN);

        match r {
            Err(ReadReadyError::Peek(_)) => { /* ★ 期望 */ }
            other => panic!("★★ 应 Peek 错误，实际 {other:?}"),
        }
        assert_eq!(backend.calls, 1, "★★ 只窥视一次");
    }

    #[test]
    fn when_ready_reports_bad_frame_not_peek_error() {
        /*
         * ★★★ 帧头非法（超长）→ 必须是 `BadFrame`，**不是** `Peek`。
         *
         * 〔为什么区分〕
         * · `Peek` = 环境问题（管道坏了）→ 可重试
         * · `BadFrame` = 协议问题（对端有 bug）→ 不该重试
         */
        let huge = MAX_FRAME_LEN + 1;
        let mut backend = MockPeek::new(vec![(4, (4 + huge) as u32, huge as u32)]);

        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(1);
        let r: Result<Option<RunnerEvent>, ReadReadyError> =
            read_frame_when_ready(&mut backend, &[][..], deadline, MAX_FRAME_LEN);

        match r {
            Err(ReadReadyError::BadFrame(_)) => { /* ★ 期望 */ }
            other => panic!("★★★ 应 BadFrame，实际 {other:?}"),
        }
    }

    #[test]
    fn when_ready_reports_frame_error_for_truncated_stream() {
        /*
         * ★★★ 窥视说「完整」，但 reader 里数据不足 → Frame 错误。
         *
         * 〔真实场景〕窥视与读取之间**对端关闭了管道** →
         * 窥视时数据在，读的时候没了 → 截断。
         */
        /* Mock 说完整（声明 100 字节），但只给 4 字节的 reader */
        let mut backend = MockPeek::new(vec![(4, 4 + 100, 100)]);

        let mut partial = Vec::new();
        partial.extend_from_slice(&100u32.to_le_bytes()); /* 只有头 */

        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(1);
        let r: Result<Option<RunnerEvent>, ReadReadyError> =
            read_frame_when_ready(&mut backend, partial.as_slice(), deadline, MAX_FRAME_LEN);

        match r {
            Err(ReadReadyError::Frame(_)) => { /* ★ 期望 */ }
            other => panic!("★★★ 应 Frame 错误（截断），实际 {other:?}"),
        }
    }

    #[test]
    fn when_ready_returns_none_on_clean_eof() {
        /*
         * ★★★ 边界：窥视说完整，但 reader 立刻 EOF → `Ok(None)`（正常结束）。
         *
         * 〔Mock 声明 0 长度帧 → 完整；reader 空 → EOF〕
         */
        let mut backend = MockPeek::new(vec![(4, 4, 0)]);

        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(1);
        let r: Result<Option<RunnerEvent>, ReadReadyError> =
            read_frame_when_ready(&mut backend, &[][..], deadline, MAX_FRAME_LEN);

        /* ★ 空 reader → read_frame 返回 Ok(None) */
        assert_eq!(r, Ok(None), "★★ 干净 EOF 应 Ok(None)");
    }

    #[test]
    fn read_ready_error_kinds_are_distinct() {
        /* ★★★ 四类错误必须能区分（调用方据此决定重试与否）。 */
        let errs = [
            ReadReadyError::WaitTimeout { waited_ms: 100 },
            ReadReadyError::Peek(PeekError::Other("p".to_string())),
            ReadReadyError::BadFrame("b".to_string()),
            ReadReadyError::Frame("f".to_string()),
        ];
        let msgs: Vec<String> = errs.iter().map(|e| e.explain()).collect();
        let uniq: std::collections::BTreeSet<&String> = msgs.iter().collect();
        assert_eq!(uniq.len(), 4, "★★★ 四类解释必须互不相同");

        /* ★ 只有 WaitTimeout 算超时 */
        assert!(errs[0].is_timeout());
        for e in &errs[1..] {
            assert!(!e.is_timeout(), "★★ {:?} 不该算超时", e);
        }
    }

    #[test]
    fn timeout_explanation_mentions_both_causes() {
        /*
         * ★★ 超时解释必须说明**两种可能原因**：
         * 对端崩溃 / 只写了一半。
         */
        let msg = ReadReadyError::WaitTimeout { waited_ms: 500 }.explain();
        assert!(msg.contains("500"), "★ 应含等待时长: {msg}");
        assert!(msg.contains("崩溃"), "★★ 应提到对端可能崩溃: {msg}");
        assert!(msg.contains("一半"), "★★ 应提到只写了一半: {msg}");
    }

    /* ── ★★★★★ 真实管道端到端（本项最重要的测试）── */

    #[test]
    fn real_pipe_end_to_end_read_when_ready() {
        /*
         * ★★★★★ 真实执行：
         * 写一个完整帧到匿名管道 → `read_frame_when_ready` 应读到。
         *
         * 〔这是 G10-wire 的端到端验收〕
         * 窥视后端用真实的 `PeekNamedPipe`；reader 用同一个管道的读端。
         */
        use std::io::Write;

        let (mut read_end, mut write_end) = make_pipe();

        /* 写入一个完整的 RunnerEvent 帧 */
        let msg = RunnerEvent::Exit {
            payload: ExitPayload { exit_code: 7, timed_out: false },
        };
        let mut frame = Vec::new();
        write_frame(&mut frame, &msg).expect("编码帧");
        write_end.write_all(&frame).expect("写管道");
        write_end.flush().expect("flush");

        let mut backend = unsafe { PipePeekBackend::new(pipe_handle(&read_end)) };
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);

        let r: Result<Option<RunnerEvent>, ReadReadyError> =
            read_frame_when_ready(&mut backend, &mut read_end, deadline, MAX_FRAME_LEN);

        assert!(r.is_ok(), "★★★★★ 真实管道端到端应成功: {r:?}");
        let got = r.unwrap().expect("应有消息");
        assert_eq!(got, msg, "★★★★★ 读到的消息应与写入的一致");
    }

    #[test]
    fn real_pipe_end_to_end_timeout_for_header_only() {
        /*
         * ★★★★★ 真实执行：只写长度头（不写 payload）→
         * `read_frame_when_ready` 必须**超时**，而不是永久阻塞。
         *
         * 〔这就是 G10-wire 要解决的原始问题〕
         */
        use std::io::Write;

        let (read_end, mut write_end) = make_pipe();

        /* 只写头：声明 200 字节 payload，一个都不写 */
        write_end.write_all(&200u32.to_le_bytes()).expect("写头");
        write_end.flush().expect("flush");

        let mut backend = unsafe { PipePeekBackend::new(pipe_handle(&read_end)) };
        let deadline = std::time::Instant::now() + std::time::Duration::from_millis(80);

        let mut reader = read_end;
        let start = std::time::Instant::now();
        let r: Result<Option<RunnerEvent>, ReadReadyError> =
            read_frame_when_ready(&mut backend, &mut reader, deadline, MAX_FRAME_LEN);
        let elapsed = start.elapsed();

        match r {
            Err(ReadReadyError::WaitTimeout { .. }) => { /* ★ 期望 */ }
            other => panic!("★★★★★ 只有头时 must 超时，实际 {other:?}"),
        }

        /*
         * ★★★ 关键：必须在 deadline 附近返回，**不能是永久阻塞**。
         * 给 2 秒余量（CI 抖动）。若真的永久阻塞 → 测试会挂到 harness 超时。
         */
        assert!(
            elapsed < std::time::Duration::from_secs(2),
            "★★★★★ 必须在 deadline 附近返回，实际 {elapsed:?}"
        );
    }


    /* ----------------------------------------------------------------
     * 缺陷 D：PeekError（携带 Win32 码，不再字符串匹配）
     * ---------------------------------------------------------------- */

    #[test]
    fn peek_error_broken_pipe_constant_is_109() {
        /*
         * ★★★★★ 109 = ERROR_BROKEN_PIPE（实测：`PeekNamedPipe` 在对端关闭后返回它）。
         *
         * 〔★★★★ 为什么必须是 109〕
         * 若写成别的值 -> `is_broken_pipe()` 永远返回 false ->
         * 「对端崩溃」被当成普通错误 -> **调用方会重试一个崩溃的 helper**。
         */
        assert_eq!(ERROR_BROKEN_PIPE, 109);
    }

    #[test]
    fn peek_error_broken_pipe_detected() {
        /* ★★★★★ 核心：Win32(109) -> is_broken_pipe() == true。 */
        let e = PeekError::Win32(ERROR_BROKEN_PIPE);
        assert!(e.is_broken_pipe(), "★★★★★ 109 必须被识别为「对端关闭」");
        assert_eq!(e.win32_code(), Some(109));
    }

    #[test]
    fn peek_error_other_win32_codes_are_not_broken_pipe() {
        /*
         * ★★★★ 其它错误码**不该**被当成「对端关闭」。
         *
         * 〔★★★★★ 这正是缺陷 D 的核心问题〕
         * 字符串匹配 `msg.contains("109")` 会**误匹配**含 109 的其它码 ->
         * 例如 1109 / 2109 / 1090 -> **把环境问题当成对端崩溃**。
         */
        for code in [0u32, 1, 5, 232, 1109, 2109, 1090, 995, 1168] {
            let e = PeekError::Win32(code);
            assert!(!e.is_broken_pipe(), "★★★★★ Win32 {code} 不该算 broken pipe");
        }
    }

    #[test]
    fn peek_error_other_variant_is_not_broken_pipe() {
        /* ★★★ mock 的 Other 变体不该算 broken pipe。 */
        let e = PeekError::Other("Win32 109".to_string());
        assert!(
            !e.is_broken_pipe(),
            "★★★★ 即使字符串里含 109，Other 变体也不该算 broken pipe（类型优先于内容）"
        );
        assert_eq!(e.win32_code(), None);
    }

    #[test]
    fn peek_error_explanations_distinguish_broken_pipe() {
        /* ★★★ broken pipe 的解释必须点明「对端关闭」。 */
        let bp = PeekError::Win32(ERROR_BROKEN_PIPE);
        let other = PeekError::Win32(232);

        assert!(bp.explain().contains("关闭"), "{}", bp.explain());
        assert!(!other.explain().contains("关闭"), "{}", other.explain());
        assert_ne!(bp.explain(), other.explain());
    }

    #[test]
    fn peek_error_display_matches_explain() {
        /* ★★ Display 与 explain 一致（否则日志与 UI 不符）。 */
        for e in [PeekError::Win32(109), PeekError::Other("x".into())] {
            assert_eq!(format!("{e}"), e.explain());
        }
    }

    #[test]
    fn peek_error_from_u32() {
        /* ★ From<u32> 便于 ? 传播。 */
        let e: PeekError = 109u32.into();
        assert!(e.is_broken_pipe());
        assert_eq!(e, PeekError::Win32(109));
    }

    #[test]
    fn wait_error_distinguishes_peek_from_bad_frame() {
        /*
         * ★★★★★ `WaitError` 必须能在**类型上**区分两类失败 ——
         * 这是缺陷 D 的第二个实例（原来是字符串 `starts_with`）。
         */
        let peek = WaitError::Peek(PeekError::Win32(109));
        let bad = WaitError::BadFrame("太长".to_string());

        assert_ne!(peek, bad);
        assert!(!matches!(peek, WaitError::BadFrame(_)));
        assert!(!matches!(bad, WaitError::Peek(_)));

        /* 解释也要能区分 */
        assert!(!peek.explain().contains("帧头"), "{}", peek.explain());
        assert!(bad.explain().contains("帧头"), "{}", bad.explain());
    }

    #[test]
    fn wait_error_from_peek_error() {
        /* ★ From<PeekError> 让 wait_for_complete_frame 里的 ? 可用。 */
        let w: WaitError = PeekError::Win32(5).into();
        assert!(matches!(w, WaitError::Peek(PeekError::Win32(5))));
    }

    #[test]
    fn read_frame_when_ready_classifies_by_type_not_string() {
        /*
         * ★★★★★ 缺陷 D 的验收：
         * 帧头非法 -> `BadFrame`（**不是** `Peek`），且与错误信息的措辞无关。
         *
         * 〔★★ 修复前〕靠 `e.starts_with("帧声明长度")` -> 措辞变了就失效。
         * 〔★★★★ 现在〕靠类型 -> 不可能误判。
         */
        let mut b = MockPeek::new(vec![(4, (4 + MAX_FRAME_LEN + 1) as u32, (MAX_FRAME_LEN + 1) as u32)]);
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(1);

        let mut reader: &[u8] = &[];
        let r: Result<Option<Frame>, ReadReadyError> =
            read_frame_when_ready(&mut b, &mut reader, deadline, MAX_FRAME_LEN);

        match r {
            Err(ReadReadyError::BadFrame(_)) => { /* ★ 期望 */ }
            other => panic!("★★★★★ 超长帧应 BadFrame，实际 {other:?}"),
        }
    }

}
