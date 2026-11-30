//! A10 集成测试：OBJ_DONT_REPARSE 是否真的拒绝父链 junction。
//!
//! 〔为什么必须是集成测试而不是单测〕
//! 单测只能测纯函数（`validate_local_directory_path`）。
//! A10 的核心断言是「内核在解析路径的每一级时都不跟随 reparse」——
//! **这需要真实创建一个 junction 才能验证。**
//!
//! 〔源码依据〕
//! codex-rs/windows-sandbox-rs/src/no_reparse_dir.rs:224-271
//!
//! 〔实测依据〕
//! probe_reparse 已证实 FILE_FLAG_OPEN_REPARSE_POINT **只作用于最终组件**，
//! 父链 junction 不被拦截。本测试验证 OBJ_DONT_REPARSE 补上了这个缺口。

use std::path::PathBuf;
use std::process::Command;

use jlc_sandbox::no_reparse::{open_directory_no_reparse, DirectoryOpenDisposition};

/// 常量：只需能打开目录
const FILE_TRAVERSE: u32 = 0x0000_0020;
/// 允许共享读写删（不钉住）
const SHARE_ALL: u32 = 0x0000_0007;

fn temp_base(tag: &str) -> PathBuf {
    let p = std::env::temp_dir().join(format!(
        "jlc-noreparse-{}-{}",
        tag,
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&p);
    std::fs::create_dir_all(&p).expect("建临时根目录");
    p
}

/// 用 `cmd /c mklink /J` 建 junction。
fn make_junction(link: &PathBuf, target: &PathBuf) -> bool {
    let out = Command::new("cmd")
        .args([
            "/c",
            "mklink",
            "/J",
            &link.to_string_lossy(),
            &target.to_string_lossy(),
        ])
        .output();
    match out {
        Ok(o) => o.status.success(),
        Err(_) => false,
    }
}

#[test]
fn plain_directory_opens() {
    let base = temp_base("plain");
    let dir = base.join("real");
    std::fs::create_dir_all(&dir).unwrap();

    let r = open_directory_no_reparse(
        &dir,
        FILE_TRAVERSE,
        SHARE_ALL,
        DirectoryOpenDisposition::OpenExisting,
    );
    assert!(
        r.is_ok(),
        "普通目录应能打开，实际: {:?}",
        r.err()
    );

    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn rejects_junction_as_final_component() {
    let base = temp_base("final");
    let target = base.join("target");
    std::fs::create_dir_all(&target).unwrap();
    let link = base.join("link");
    if !make_junction(&link, &target) {
        eprintln!("跳过：无法创建 junction（可能缺少权限）");
        let _ = std::fs::remove_dir_all(&base);
        return;
    }

    let r = open_directory_no_reparse(
        &link,
        FILE_TRAVERSE,
        SHARE_ALL,
        DirectoryOpenDisposition::OpenExisting,
    );
    assert!(
        r.is_err(),
        "★★ junction 作为最终组件必须被拒，但它被打开了 —— A10 失效！"
    );
    let msg = r.err().unwrap();
    assert!(
        msg.contains("reparse"),
        "错误信息应提到 reparse point，实际: {msg}"
    );

    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn rejects_junction_in_parent_chain() {
    /*
     * 这是 A10 相对 codex「只查最终组件」的关键差异点，
     * 也是 probe_reparse 实测发现的真实缺口。
     *
     * 结构：base/link(sub→target) / target/sub/child
     * 打开路径：base/link/child  ← 父链里含 junction
     */
    let base = temp_base("parent");
    let target = base.join("target");
    std::fs::create_dir_all(&target).unwrap();
    let sub = target.join("sub");
    std::fs::create_dir_all(&sub).unwrap();

    let link = base.join("link");
    if !make_junction(&link, &target) {
        eprintln!("跳过：无法创建 junction");
        let _ = std::fs::remove_dir_all(&base);
        return;
    }

    /* 确认路径确实可解析（不检查时会成功） */
    let through_link = link.join("sub");
    assert!(
        through_link.exists(),
        "前置条件：link\\sub 应存在（junction 生效）"
    );

    let r = open_directory_no_reparse(
        &through_link,
        FILE_TRAVERSE,
        SHARE_ALL,
        DirectoryOpenDisposition::OpenExisting,
    );

    /*
     * ★★★ 这是本测试的核心断言。
     * 若 OBJ_DONT_REPARSE 生效 → 拒绝；
     * 若失效 → 成功打开，说明父链 junction 未被拦截（安全漏洞）。
     */
    assert!(
        r.is_err(),
        "★★★ 父链 junction 必须被拒！若通过，说明 OBJ_DONT_REPARSE 未生效 —— \
         攻击者可通过链接绕过 ACL。路径: {}",
        through_link.display()
    );

    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn open_or_create_creates_missing_dir() {
    let base = temp_base("create");
    let dir = base.join("newdir");
    assert!(!dir.exists());

    let r = open_directory_no_reparse(
        &dir,
        FILE_TRAVERSE,
        SHARE_ALL,
        DirectoryOpenDisposition::OpenOrCreate,
    );
    assert!(r.is_ok(), "OpenOrCreate 应创建目录，实际: {:?}", r.err());
    assert!(dir.exists(), "目录应已被创建");

    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn open_existing_fails_on_missing_dir() {
    let base = temp_base("missing");
    let dir = base.join("nope");

    let r = open_directory_no_reparse(
        &dir,
        FILE_TRAVERSE,
        SHARE_ALL,
        DirectoryOpenDisposition::OpenExisting,
    );
    assert!(r.is_err(), "OpenExisting 对不存在的目录应失败");

    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn rejects_unc_path() {
    let r = open_directory_no_reparse(
        std::path::Path::new(r"\\server\share\dir"),
        FILE_TRAVERSE,
        SHARE_ALL,
        DirectoryOpenDisposition::OpenExisting,
    );
    assert!(r.is_err(), "UNC 路径必须被拒（不是本地盘）");
}
