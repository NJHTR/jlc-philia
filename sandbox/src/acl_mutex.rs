//! A9：ACL 读改写的跨进程互斥。
//!
//! 〔为什么需要〕
//! 改 DACL 是「读 → 改 → 写」三步：
//!   GetNamedSecurityInfoW → SetEntriesInAclW → SetNamedSecurityInfoW
//! 若两个进程同时改同一目录 → 后写的覆盖先写的 → **丢失更新**。
//!
//! 〔源码依据〕
//! codex `setup_provisioning/read_acl_mutex.rs`（56 行）：
//!   用命名互斥量 `Local\CodexSandboxReadAcl`，**单飞**语义（拿不到就返回 None，不阻塞）。
//!
//! 〔我方相对 codex 的改进〕
//!   ★ 按路径分组的锁名（codex 只有一把全局锁 → 多工作区被串行化）
//!   ★ 显式区分「对象存在」与「有人持锁」两种语义（见 §实测②）
//!
//! 〔★★★ 实测结论（probe_mutex_semantics）〕
//!   ① `CreateMutexW(bInitialOwner=1)` **创建即持有**（lastError=0）
//!   ①b 最后一个句柄关闭 → 对象销毁；再次创建 lastError=0
//!   ①c 同进程第二个句柄 → lastError=183（ERROR_ALREADY_EXISTS）
//!   ② ★★ **ReleaseMutex 但保持句柄打开时，另一个进程仍返回 183**
//!      ⇒ 「对象存在」≠「有人持有锁」。这是单飞的**真实误判风险**。
//!   ③ 持有者崩溃（不 Release 不 Close）→ 对象随句柄关闭销毁 → **下一个能获取**
//!      ⇒ 不会永久卡住（安全）
//!   ④ 正常持有期间 → 拿到 183（单飞成立）；退出后 → 能获取
//!   ⑤ `OpenMutexW` 对已销毁对象返回 `0x80070002`（HRESULT 形式的 FILE_NOT_FOUND）
//!
//! 〔实测②的缓解〕
//! 误判窗口 = 「ReleaseMutex 之后、CloseHandle 之前」这段时间。
//! codex 的 Drop 里两步连续执行 → 窗口极窄（微秒级）。
//! 我方：把 Release 与 Close 紧挨着写，且**不在两者之间做任何事**，
//!       并在注释里标明这个约束，防止后来人插入代码。
//!
//! 〔为什么误判方向是安全的〕
//! 误判 = 「以为有人在做，实际没有」→ 调用方跳过本次改动。
//! 但 ACL 改动是**幂等**的：跳过只会导致「这次没改」，
//! 而对方的改动已经完成（因为对象存在说明曾有进程创建它）。
//! → **跳过是安全的**（比「两个进程同时改导致丢失更新」安全得多）。

use std::os::windows::ffi::OsStrExt;

use windows::core::PCWSTR;
use windows::Win32::Foundation::{CloseHandle, ERROR_ALREADY_EXISTS, HANDLE};
use windows::Win32::System::Threading::{CreateMutexW, OpenMutexW, ReleaseMutex, MUTEX_ALL_ACCESS};

/// 互斥量名前缀。
///
/// 〔为什么用 `Local\` 而不是 `Global\`〕
///   · `Local\` → 当前登录会话（每个会话独立）
///   · `Global\` → 全机器（跨会话共享）
///
/// ACL 改动只影响当前会话的沙箱进程 → 用 `Local\`。
/// 用 `Global\` 会让不同用户的沙箱互相阻塞（无谓的串行化）。
///
/// 〔为什么不复用 codex 的名字〕
/// 若同机装了 codex 与我们 → 两者的锁会互相阻塞（无谓耦合）。
///
/// 来源：codex `read_acl_mutex.rs:13`（`Local\CodexSandboxReadAcl`）
pub const ACL_MUTEX_PREFIX: &str = "Local\\JlcSandboxAcl";

/// 一把 ACL 互斥量的持有凭证。Drop 时释放 + 关闭。
///
/// 〔Drop 的顺序至关重要〕
/// ReleaseMutex 必须在 CloseHandle **之前**且**紧挨着**执行。
/// 实测②：若 Release 后保持句柄打开，别的进程会看到 183（以为有人持锁）。
/// → 两步之间不得插入任何代码（包括日志）。
pub struct AclMutexGuard {
    handle: HANDLE,
    name: String,
}

impl AclMutexGuard {
    /// 这把锁对应的名字（诊断用）。
    pub fn name(&self) -> &str {
        &self.name
    }
}

impl Drop for AclMutexGuard {
    fn drop(&mut self) {
        unsafe {
            // ★★★ 这两行必须紧挨着 —— 中间插入任何代码都会扩大误判窗口（见实测②）
            let _ = ReleaseMutex(self.handle);
            let _ = CloseHandle(self.handle);
        }
    }
}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/// 由路径派生锁名。
///
/// 〔为什么按路径分组〕
/// codex 只有一把全局锁 → 改 A 目录与改 B 目录被串行化（无谓）。
/// 按路径分组后：
///   · 不同目录 → 并行（快）
///   · 同一目录 → 单飞（正确）
///
/// 〔为什么用哈希而不是路径本身〕
/// 互斥量名有长度限制（MAX_PATH 级别），完整路径可能超限。
/// 且路径里的 `\` 在对象名里语义特殊（会被当成分隔）。
///
/// 〔哈希算法的选择〕
/// FNV-1a 64 位：足够分散、无需依赖 crypto 库、确定性。
/// 碰撞概率对「同时存在的锁数量」而言可忽略（即使 10 万个目录，碰撞率 ~1e-9）。
pub fn mutex_name_for_path(path: &str) -> String {
    format!("{ACL_MUTEX_PREFIX}-{:016x}", fnv1a64(path.as_bytes()))
}

/// FNV-1a 64 位哈希。
fn fnv1a64(bytes: &[u8]) -> u64 {
    const OFFSET: u64 = 0xcbf2_9ce4_8422_2325;
    const PRIME: u64 = 0x0000_0100_0000_01b3;
    let mut h = OFFSET;
    for &b in bytes {
        h ^= b as u64;
        h = h.wrapping_mul(PRIME);
    }
    h
}

/// 尝试获取 ACL 互斥量。**拿不到返回 Ok(None)，不阻塞。**
///
/// 〔单飞语义（照 codex）〕
/// 拿不到 = 别人正在改同一目录 → 调用方应当**当作「已经好了」继续**，
/// 而不是失败、也不该等待。
///
/// 〔为什么不阻塞〕
/// ACL 改动是幂等的：别人的改动和我们想做的相同。
/// 阻塞只会让多个进程排队做同一件事。
///
/// 来源：codex `read_acl_mutex.rs:36`（`acquire_read_acl_mutex`）
pub fn try_acquire_acl_mutex(path: &str) -> Result<Option<AclMutexGuard>, String> {
    let name = mutex_name_for_path(path);
    let n = wide(&name);

    unsafe {
        /*
         * bInitialOwner = true：
         *   · 若互斥量**新建** → 调用线程立即成为持有者
         *   · 若互斥量**已存在** → 该参数被忽略，我们不持有
         *
         * 实测① 证实前者；实测①c 证实后者返回 ERROR_ALREADY_EXISTS。
         */
        let h = CreateMutexW(None, true, PCWSTR(n.as_ptr()));
        let handle = match h {
            Ok(h) => h,
            Err(e) => return Err(format!("CreateMutexW({name}) 失败: {e}")),
        };

        let err = windows::Win32::Foundation::GetLastError();

        if err == ERROR_ALREADY_EXISTS {
            /* 已存在 → 别人持有（或对象残留）→ 单飞：返回 None */
            let _ = CloseHandle(handle);
            return Ok(None);
        }

        Ok(Some(AclMutexGuard { handle, name }))
    }
}

/// 探测某路径的 ACL 互斥量对象是否存在（**不获取**）。
///
/// 〔用途〕
/// 诊断「是否有进程正在改这个目录」。
/// codex 有对应函数 `read_acl_mutex_exists`（`read_acl_mutex.rs:24`）。
///
/// 〔★ 实测⑤：错误码是 HRESULT 形式〕
/// `OpenMutexW` 在 windows crate 里返回 `Result`，
/// 「对象不存在」的错误码是 `0x80070002`
/// （= `HRESULT_FROM_WIN32(ERROR_FILE_NOT_FOUND)` = 2147942402）。
/// **不能**直接和 `ERROR_FILE_NOT_FOUND`(2) 比较。
pub fn acl_mutex_exists(path: &str) -> Result<bool, String> {
    let name = mutex_name_for_path(path);
    let n = wide(&name);

    unsafe {
        let r = OpenMutexW(MUTEX_ALL_ACCESS, false, PCWSTR(n.as_ptr()));
        match r {
            Ok(h) => {
                let _ = CloseHandle(h);
                Ok(true)
            }
            Err(e) => {
                let code = e.code().0 as u32;
                /* 0x80070002 = HRESULT_FROM_WIN32(ERROR_FILE_NOT_FOUND) */
                const HR_FILE_NOT_FOUND: u32 = 0x8007_0002;
                if code == HR_FILE_NOT_FOUND {
                    Ok(false)
                } else {
                    Err(format!("OpenMutexW({name}) 失败: 0x{code:08X} ({e})"))
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mutex_name_is_deterministic() {
        let a = mutex_name_for_path(r"C:\ws");
        let b = mutex_name_for_path(r"C:\ws");
        assert_eq!(a, b, "同一路径必须得到同一锁名");
    }

    #[test]
    fn mutex_name_differs_for_different_paths() {
        let a = mutex_name_for_path(r"C:\ws1");
        let b = mutex_name_for_path(r"C:\ws2");
        assert_ne!(a, b, "不同路径必须得到不同锁名（否则无谓串行化）");
    }

    #[test]
    fn mutex_name_has_prefix() {
        let n = mutex_name_for_path(r"C:\ws");
        assert!(n.starts_with(ACL_MUTEX_PREFIX), "锁名应以 {ACL_MUTEX_PREFIX} 开头，实际 {n}");
    }

    #[test]
    fn mutex_name_contains_only_hex_after_prefix() {
        let n = mutex_name_for_path(r"C:\ws\with\backslashes\and spaces");
        let suffix = n.strip_prefix(ACL_MUTEX_PREFIX).unwrap();
        /* 形如 "-0123456789abcdef" */
        assert!(suffix.starts_with('-'), "后缀应以 - 开头，实际 {suffix}");
        let hex = &suffix[1..];
        assert_eq!(hex.len(), 16, "应为 16 位十六进制，实际 {hex:?}");
        assert!(
            hex.chars().all(|c| c.is_ascii_hexdigit()),
            "应全为十六进制字符（路径里的分隔符不能泄漏进对象名），实际 {hex}"
        );
    }

    #[test]
    fn fnv1a64_known_vector() {
        /* FNV-1a 64 对空串的标准值 */
        assert_eq!(fnv1a64(b""), 0xcbf2_9ce4_8422_2325);
        /* 对 "a" 的标准值 */
        assert_eq!(fnv1a64(b"a"), 0xaf63_dc4c_8601_ec8c);
    }

    #[test]
    fn acquire_succeeds_first_time() {
        let path = format!(r"C:\test-acquire-{}", std::process::id());
        let g = try_acquire_acl_mutex(&path).expect("首次获取应成功");
        assert!(g.is_some(), "首次获取应拿到 Some");
        drop(g);
    }

    #[test]
    fn acquire_fails_while_held() {
        let path = format!(r"C:\test-held-{}", std::process::id());
        let g1 = try_acquire_acl_mutex(&path).expect("首次获取应成功");
        assert!(g1.is_some());

        /* 在同一进程内再获取 —— 对象已存在 → 应返回 None */
        let g2 = try_acquire_acl_mutex(&path).expect("第二次调用不应报错");
        assert!(
            g2.is_none(),
            "★★ 持有期间再获取必须返回 None（单飞语义）"
        );

        drop(g1);
        /* 释放后再获取 → 应成功 */
        let g3 = try_acquire_acl_mutex(&path).expect("释放后获取应成功");
        assert!(g3.is_some(), "★★ 释放后应能重新获取（对象已随句柄关闭销毁）");
        drop(g3);
    }

    #[test]
    fn different_paths_do_not_block_each_other() {
        let p1 = format!(r"C:\test-a-{}", std::process::id());
        let p2 = format!(r"C:\test-b-{}", std::process::id());

        let g1 = try_acquire_acl_mutex(&p1).expect("p1 应成功");
        let g2 = try_acquire_acl_mutex(&p2).expect("p2 应成功");

        assert!(g1.is_some(), "p1 应拿到");
        assert!(
            g2.is_some(),
            "★★ 不同路径不能互相阻塞（这是相对 codex 全局锁的关键改进）"
        );

        drop(g1);
        drop(g2);
    }

    #[test]
    fn exists_returns_false_for_unused_path() {
        let path = format!(r"C:\test-exists-none-{}", std::process::id());
        let e = acl_mutex_exists(&path).expect("探测不应报错");
        assert!(!e, "未使用的路径应报不存在（★ 注意 HRESULT 错误码处理）");
    }

    #[test]
    fn exists_returns_true_while_held() {
        let path = format!(r"C:\test-exists-held-{}", std::process::id());
        let g = try_acquire_acl_mutex(&path).expect("获取应成功");
        assert!(g.is_some());

        let e = acl_mutex_exists(&path).expect("探测不应报错");
        assert!(e, "持有期间应报存在");

        drop(g);
        let e2 = acl_mutex_exists(&path).expect("释放后探测不应报错");
        assert!(!e2, "释放后应报不存在（句柄关闭 → 对象销毁）");
    }

    #[test]
    fn guard_exposes_name() {
        let path = format!(r"C:\test-name-{}", std::process::id());
        let g = try_acquire_acl_mutex(&path).expect("获取应成功").expect("应有 guard");
        assert!(g.name().contains("JlcSandboxAcl"), "guard 应暴露锁名，实际 {}", g.name());
        drop(g);
    }
}
