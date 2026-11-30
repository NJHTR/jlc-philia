//! 探针：length-prefixed framing 的边界行为
//!
//! 〔为什么必须测〕
//! codex 的 framed_io.rs 用「4 字节小端长度前缀 + JSON」。
//! 关键是**未信任输入**的处理：
//!   ① 超大帧（> 8MB）是否被拒？
//!   ② 声明长度 > 实际数据（截断）时行为？
//!   ③ EOF 与「读到一半」如何区分？
//!   ④ 长度前缀自描述 —— 是否可能被用来做内存耗尽攻击？
//!
//! 这些是 IPC 的安全边界，必须实测。

use std::io::{Read, Write};

const MAX_FRAME_LEN: usize = 8 * 1024 * 1024;

/// 复刻 codex 的 write_frame（framed_io.rs:16）
fn write_frame<W: Write>(mut writer: W, payload: &[u8]) -> Result<(), String> {
    if payload.len() > MAX_FRAME_LEN {
        return Err(format!("frame too large: {}", payload.len()));
    }
    let len = payload.len() as u32;
    writer.write_all(&len.to_le_bytes()).map_err(|e| e.to_string())?;
    writer.write_all(payload).map_err(|e| e.to_string())?;
    writer.flush().map_err(|e| e.to_string())?;
    Ok(())
}

/// 复刻 codex 的 read_frame（framed_io.rs:27）
fn read_frame<R: Read>(mut reader: R) -> Result<Option<Vec<u8>>, String> {
    let mut len_buf = [0u8; 4];
    match reader.read_exact(&mut len_buf) {
        Ok(()) => {}
        Err(err) if err.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(err) => return Err(err.to_string()),
    }
    let len = u32::from_le_bytes(len_buf) as usize;
    if len > MAX_FRAME_LEN {
        return Err(format!("frame too large: {len}"));
    }
    let mut payload = vec![0u8; len];      // ★ 这里可能分配大内存
    reader.read_exact(&mut payload).map_err(|e| e.to_string())?;
    Ok(Some(payload))
}

fn main() -> std::process::ExitCode {
    println!("=== 探针：framing 的边界行为 ===\n");

    /* ── ① 正常 round-trip ── */
    println!("[1] 正常 round-trip");
    {
        let mut buf = Vec::new();
        write_frame(&mut buf, b"hello").ok();
        println!("    写入 5 字节 payload → 总长 {} 字节（4 前缀 + 5）", buf.len());
        println!("    前缀字节: {:?}（小端 u32 = {}）", &buf[..4], u32::from_le_bytes([buf[0], buf[1], buf[2], buf[3]]));
        match read_frame(buf.as_slice()) {
            Ok(Some(v)) => println!("    读回: {:?}", String::from_utf8_lossy(&v)),
            Ok(None) => println!("    读到 EOF（错）"),
            Err(e) => println!("    错误: {e}"),
        }
    }

    /* ── ② 超大帧写入被拒 ── */
    println!("\n[2] ★ 超大帧（> 8MB）写入");
    {
        let big = vec![0u8; MAX_FRAME_LEN + 1];
        let mut buf = Vec::new();
        match write_frame(&mut buf, &big) {
            Ok(()) => println!("    ✗ 竟然写成功了"),
            Err(e) => println!("    ✓ 被拒: {e}"),
        }
    }

    /* ── ③ 超大帧读取被拒（伪造长度前缀） ── */
    println!("\n[3] ★ 伪造超大长度前缀（模拟攻击者）");
    {
        /* 构造一个声明 100MB 但实际没数据的流 */
        let mut evil = Vec::new();
        let fake_len: u32 = 100 * 1024 * 1024;   // 100MB
        evil.extend_from_slice(&fake_len.to_le_bytes());
        /* 不给实际数据 */
        match read_frame(evil.as_slice()) {
            Ok(_) => println!("    ✗ 竟然接受了"),
            Err(e) => println!("    ✓ 被拒: {e}"),
        }
        println!("    〔关键〕检查发生在**分配内存之前** → 不会因 100MB 声明而分配 100MB");
    }

    /* ── ④ 边界：正好 8MB ── */
    println!("\n[4] 边界：正好 8MB（MAX_FRAME_LEN）");
    {
        let exact = vec![0u8; MAX_FRAME_LEN];
        let mut buf = Vec::new();
        match write_frame(&mut buf, &exact) {
            Ok(()) => println!("    ✓ 8MB 正好允许（内存允许，但注意这是 8MB 分配）"),
            Err(e) => println!("    ✗ 被拒: {e}"),
        }
    }

    /* ── ⑤ 截断：声明 N 字节但只给 N-1 ── */
    println!("\n[5] ★ 截断：声明 10 字节但只给 9");
    {
        let mut evil = Vec::new();
        evil.extend_from_slice(&10u32.to_le_bytes());
        evil.extend_from_slice(b"123456789");   // 只有 9 字节
        match read_frame(evil.as_slice()) {
            Ok(_) => println!("    ✗ 竟然读到了"),
            Err(e) => println!("    ✓ 报错: {e}"),
        }
    }

    /* ── ⑥ EOF 判定 ── */
    println!("\n[6] EOF 判定（空流）");
    {
        match read_frame(&b""[..]) {
            Ok(None) => println!("    ✓ 返回 None（EOF），不是错误"),
            Ok(Some(_)) => println!("    ✗ 意外读到数据"),
            Err(e) => println!("    ✗ 报错了: {e}（应返回 None）"),
        }
    }

    /* ── ⑦ 部分前缀（只有 2 字节） ── */
    println!("\n[7] 部分前缀（只有 2 字节，不足 4）");
    {
        match read_frame(&b"ab"[..]) {
            Ok(None) => println!("    返回 None —— 把「前缀不完整」当成 EOF"),
            Ok(Some(_)) => println!("    读到数据"),
            Err(e) => println!("    报错: {e}"),
        }
        println!("    〔注意〕这会**静默丢帧** —— 前缀不完整被当成 EOF");
    }

    /* ── ⑧ 多个帧连续 ── */
    println!("\n[8] 多个帧连续（stream 语义）");
    {
        let mut buf = Vec::new();
        write_frame(&mut buf, b"frame1").ok();
        write_frame(&mut buf, b"frame2").ok();
        write_frame(&mut buf, b"frame3").ok();
        let mut cursor = buf.as_slice();
        let mut count = 0;
        loop {
            match read_frame(&mut cursor) {
                Ok(Some(v)) => {
                    println!("    第 {} 帧: {:?}", count + 1, String::from_utf8_lossy(&v));
                    count += 1;
                }
                Ok(None) => break,
                Err(e) => { println!("    错误: {e}"); break; }
            }
        }
        println!("    共读到 {count} 帧（应为 3）");
    }

    println!("\n=== 判读 ===");
    println!("① 正常 round-trip 正确");
    println!("② 超大帧写入被拒（保护发送方）");
    println!("③ ★ 伪造超大长度前缀被拒 —— **检查在分配之前**，不会内存耗尽");
    println!("④ 8MB 边界允许");
    println!("⑤ 截断（声明>实际）报错");
    println!("⑥ EOF 返回 None");
    println!("⑦ ★★ 部分前缀（<4 字节）被当成 EOF —— **会静默丢帧**");
    println!();
    println!("〔⑦ 是一个真实的边界缺陷〕");
    println!("若管道在写入 2 字节后断开 → read_frame 返回 Ok(None) →");
    println!("调用方以为「流正常结束」→ **丢失了一个待发送的消息**且无从察觉。");
    println!("→ 我方设计应区分「干净的 EOF」与「帧不完整」，后者报错。");

    std::process::ExitCode::SUCCESS
}
