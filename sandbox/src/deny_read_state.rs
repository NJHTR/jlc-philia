//! A7：deny-read ACE 的跨运行持久状态。
//!
//! 〔为什么需要〕
//! workspace-write / elevated 会话**故意保留 ACL** —— 因为子进程可能比启动器活得久。
//! 这让 ACE 集合**跨运行有状态**。
//! 若不持久化路径集合：
//!   · 上次禁读了 `C:\ws\.env`，这次策略不再包含它 → **旧 ACE 永远留下**
//!   · 用户改了 denyRead 配置 → 旧限制不消失 → 「配置不生效」
//!
//! 〔源码依据〕
//! codex `deny_read_state.rs`（167 行全文）
//!
//! 〔codex 源码注释的四个关键点（逐条对应我方实现）〕
//!   1. "Persist the paths applied for each SID"
//!   2. "**apply the new desired set first, and only then revoke stale paths**"
//!      → 顺序很重要：若先撤销再应用，中间态是「完全不限制」→ 窗口期内可读
//!   3. "so profile changes do not leave old deny-read ACEs behind"
//!   4. "Malformed bookkeeping is rebuilt after applying current denies.
//!      **Unknown historical restrictions cannot safely be revoked and remain in place.**"
//!      → 状态损坏时不尝试撤销（因为不知道该撤什么）→ 残留但安全
//!
//! 〔A6/A7/A8 职责边界〕
//!   A6: 策略 → 展开成 desired_paths
//!   A7: desired_paths + 持久状态 → 算出「该加/该撤」（本模块）
//!   A8: 按路径做 grant/revoke（带 standing/revocable 语义）
//!
//! 〔本模块的可测试性设计〕
//! 真正改 ACL 需要提权（`SetNamedSecurityInfoW`）。
//! → 把「授/撤」抽成 `AclOps` trait，纯逻辑（状态机 + 差异计算）可完整测试。

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

/// 状态文件名。
///
/// 来源：codex `deny_read_state.rs:28`（`DENY_READ_ACL_STATE_FILE`）
pub const DENY_READ_STATE_FILENAME: &str = "deny_read_acl_state.json";

/// 状态格式版本。
///
/// 〔codex 没有版本字段〕
/// 我方加：便于将来迁移（I4 的 marker 已有先例）。
pub const DENY_READ_STATE_VERSION: u32 = 1;

/// 单个 principal 的记录。
///
/// 来源：codex `deny_read_state.rs:31`（`principals: BTreeMap<String, Vec<PathBuf>>`）
///
/// 〔我方扩展〕
/// codex 只存 `Vec<PathBuf>`。
/// 我方存结构体，带 `sid` 与 `updated_at`：
///   · `sid` —— 诊断（账号名与 SID 的对应关系）
///   · `updated_at` —— 诊断 + 将来做「陈旧状态清理」
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
pub struct PrincipalState {
    /// principal 的 SID（诊断用；重装后 SID 会变）。
    #[serde(default)]
    pub sid: Option<String>,

    /// 已应用的路径（**照 codex 用 Vec，写时排序**）。
    #[serde(default)]
    pub paths: Vec<PathBuf>,

    /// 更新时间（ISO 8601 UTC）。
    #[serde(default)]
    pub updated_at: Option<String>,
}

/// 持久状态。
///
/// 来源：codex `deny_read_state.rs:30`（`PersistentDenyReadAclState`）
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PersistentDenyReadAclState {
    /// 格式版本（我方扩展）。
    #[serde(default = "default_version")]
    pub version: u32,

    /// principal 名 → 记录。
    ///
    /// 〔为什么用 BTreeMap〕
    /// 确定性序列化顺序（便于 diff、便于测试）。
    #[serde(default)]
    pub principals: BTreeMap<String, PrincipalState>,
}

fn default_version() -> u32 {
    DENY_READ_STATE_VERSION
}

impl Default for PersistentDenyReadAclState {
    fn default() -> Self {
        Self {
            version: DENY_READ_STATE_VERSION,
            principals: BTreeMap::new(),
        }
    }
}

/* ────────────────────────────────────────────────────────────
 * 路径键（照 codex 的 lexical_path_key）
 * ──────────────────────────────────────────────────────────── */

/// 词法路径键：用于**比较两个路径是否指同一对象**（不访问文件系统）。
///
/// 来源：codex `deny_read_acl.rs`（`lexical_path_key`）
///
/// 〔为什么需要它，而不是直接比较 PathBuf〕
/// `C:\ws\.env` 与 `C:\ws\sub\..\.env` 和 `c:\WS\.env` 是同一对象，
/// 但 `PathBuf` 的 `==` 会判不同。
/// → 若不做归一化，状态里会残留大量「看似不同」的重复路径 → 无法撤销。
///
/// 〔归一化做什么〕
///   ① 反斜杠统一
///   ② 小写化（Windows 路径大小写不敏感）
///   ③ 折叠 `.` 与 `..`
///   ④ 去掉尾部反斜杠（根目录除外）
///
/// 〔不做什么（重要）〕
///   · **不**解析 junction/symlink（那需要文件系统访问，且有 TOCTOU）
///   · **不**调用 GetFullPathName（同样有 TOCTOU 与时序依赖）
/// → 纯词法、确定性、零 IO。
pub fn lexical_path_key(path: &Path) -> String {
    let s = path.to_string_lossy().replace('/', "\\");

    /* 拆成组件，折叠 . 与 .. */
    let mut out: Vec<&str> = Vec::new();
    for comp in s.split('\\') {
        match comp {
            "" => {
                /* 空组件（连续分隔符）：只在开头保留一个（UNC 前缀） */
                if out.is_empty() {
                    out.push("");
                }
            }
            "." => {}
            ".." => {
                /* 弹出上一个（但不弹掉盘符根） */
                if out.len() > 1 {
                    out.pop();
                }
            }
            other => out.push(other),
        }
    }

    let joined = out.join("\\");
    joined.to_lowercase()
}

/* ────────────────────────────────────────────────────────────
 * ACL 操作抽象
 * ──────────────────────────────────────────────────────────── */

/// 授/撤 ACE 的结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AclOpOutcome {
    /// 成功。
    Ok,
    /// 路径不存在（可容忍 —— 撤销时路径可能已被删）。
    NotFound,
    /// 失败（**必须记录，不能静默**）。
    Failed { error: String },
    /// 被拒绝（策略/权限）。
    Denied { error: String },
}

impl AclOpOutcome {
    pub fn is_ok(&self) -> bool {
        matches!(self, Self::Ok)
    }
    /// 是否算「成功」（NotFound 在撤销时也算成功）。
    pub fn is_effectively_ok(&self) -> bool {
        matches!(self, Self::Ok | Self::NotFound)
    }
}

/// ACL 操作接口（可注入，便于测试）。
///
/// 〔为什么要 trait〕
/// 真正改 ACL 需要提权 + 真实文件系统。
/// 抽成 trait 后：
///   · 纯逻辑（顺序/差异/状态）可完整测试
///   · 生产实现走 A8
pub trait AclOps {
    /// 给路径加 deny-read ACE。
    fn apply_deny_read(&mut self, path: &Path, principal: &str) -> AclOpOutcome;

    /// 撤销路径上的 deny-read ACE。
    fn revoke_deny_read(&mut self, path: &Path, principal: &str) -> AclOpOutcome;
}

/// 一次同步的结果。
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct SyncOutcome {
    /// 成功应用的路径（**这是实际生效的集合**）。
    pub applied: Vec<PathBuf>,
    /// 撤销的路径。
    pub revoked: Vec<PathBuf>,
    /// 应用失败（记录但**不阻断**）。
    pub apply_failures: Vec<String>,
    /// 撤销失败（记录但**不阻断**）。
    ///
    /// 〔★★ 我方相对 codex 的改进〕
    /// codex：`let _ = revoke_ace(&path, psid);` —— **失败完全静默**。
    /// 我方：记进诊断报告，但不阻断（撤销失败不该阻止沙箱启动）。
    ///
    /// 〔为什么静默是有害的〕
    /// 撤销失败 = 旧 ACE 还在 = 策略变更没生效 → 用户困惑「配置改了但还禁读」。
    pub revoke_failures: Vec<String>,
    /// 状态文件是否损坏（若损坏，`malformed_rebuilt` 为 true）。
    pub malformed_rebuilt: bool,
}

/// 同步某个 principal 的 deny-read ACE 集合。
///
/// 来源：codex `deny_read_state.rs:44`（`sync_persistent_deny_read_acls`）
///
/// 〔★★★ 顺序：先应用新的，再撤销陈旧的（照 codex）〕
/// 源码注释：
///   "apply the new desired set first, and only then revoke stale paths
///    from the same SID"
///
/// **〔为什么顺序很重要〕**
/// 若先撤销再应用：
///   · 中间态 = 「旧的不限制 + 新的还没加」→ **完全不限制**
///   · 窗口期内（可能几十毫秒）文件可读
/// → 先应用让中间态是「旧的 + 新的」（超集）→ **过度限制但安全**
///
/// 〔★★ 状态损坏时的处置（照 codex）〕
/// 源码注释：
///   "Malformed bookkeeping is rebuilt after applying current denies.
///    **Unknown historical restrictions cannot safely be revoked and remain in place.**"
/// → 状态损坏时：**不尝试撤销**（因为不知道该撤什么）→ 残留但安全。
pub fn sync_deny_read_acls(
    state_path: &Path,
    principal: &str,
    principal_sid: Option<&str>,
    desired_paths: &[PathBuf],
    ops: &mut dyn AclOps,
) -> Result<SyncOutcome, String> {
    let (mut state, malformed_rebuilt) = load_state(state_path);

    let previous_paths: Vec<PathBuf> = state
        .principals
        .get(principal)
        .map(|p| p.paths.clone())
        .unwrap_or_default();

    /* ── ① 先应用新的 ── */
    let mut applied: Vec<PathBuf> = Vec::new();
    let mut apply_failures: Vec<String> = Vec::new();
    let mut applied_keys: BTreeSet<String> = BTreeSet::new();

    for path in desired_paths {
        let key = lexical_path_key(path);
        /* 去重：同一词法键只应用一次 */
        if applied_keys.contains(&key) {
            continue;
        }

        match ops.apply_deny_read(path, principal) {
            AclOpOutcome::Ok => {
                applied_keys.insert(key);
                applied.push(path.clone());
            }
            AclOpOutcome::NotFound => {
                /*
                 * 〔路径不存在 → 跳过（不物化）〕
                 *
                 * codex 的 `deny_read_acl.rs:76-80` 会 `create_dir_all` 物化。
                 * 我方**不物化**（见设计 §4.5 的改进）：
                 *   · 物化会产生大量空目录/空文件
                 *   · 若把 `C:\ws\.env` 物化成**目录**，用户将来无法创建同名文件
                 * → 只对**已存在**的路径加 ACE。
                 *
                 * 〔代价〕若路径稍后才被创建 → 本次不保护。
                 * 但这比「破坏用户目录」好。→ OUTCOME 里记录为失败便于诊断。
                 */
                apply_failures.push(format!(
                    "路径不存在，未应用: {}（不物化以避免空目录/占位文件）",
                    path.display()
                ));
            }
            AclOpOutcome::Failed { error } => {
                apply_failures.push(format!("应用 {} 失败: {error}", path.display()));
            }
            AclOpOutcome::Denied { error } => {
                apply_failures.push(format!("应用 {} 被拒绝: {error}", path.display()));
            }
        }
    }

    /* ── ② 再撤销陈旧的 ── */
    let mut revoked: Vec<PathBuf> = Vec::new();
    let mut revoke_failures: Vec<String> = Vec::new();

    /*
     * 〔★★★ 状态损坏时不撤销（照 codex）〕
     * "Unknown historical restrictions cannot safely be revoked"
     *
     * 〔为什么〕
     * 状态损坏 → 我们不知道上次授了哪些 → 若「撤销 parse 到的残余」，
     * 可能撤销了**当前策略仍需要**的路径 → 安全降级但行为错乱。
     * → 不撤销：残留但安全。
     *
     * 〔★★ 我方补充：把「尽力救出的历史路径」写回状态〕
     * 若 load_state 的尽力恢复救出了部分 principals，
     * 那些路径是**确实知道**的历史限制。
     * 本次不撤销（保守），但写回状态 → **下次运行能正常撤销**。
     * → 避免了 codex 的「一次损坏 = 永久残留」。
     */
    if !malformed_rebuilt {
        for path in &previous_paths {
            let key = lexical_path_key(path);
            /* 仍需要的 → 保留 */
            if applied_keys.contains(&key) {
                continue;
            }

            match ops.revoke_deny_read(path, principal) {
                AclOpOutcome::Ok | AclOpOutcome::NotFound => {
                    revoked.push(path.clone());
                }
                AclOpOutcome::Failed { error } => {
                    revoke_failures.push(format!("撤销 {} 失败: {error}", path.display()));
                }
                AclOpOutcome::Denied { error } => {
                    revoke_failures.push(format!("撤销 {} 被拒绝: {error}", path.display()));
                }
            }
        }
    }

    /* ── ③ 更新状态 ── */
    /*
     * 〔★★★ 要写进状态的路径集合〕
     *
     * 正常情况下 = `applied`（本次实际生效的）。
     *
     * **畸形重建时还要并入「尽力救出的历史路径」**：
     *   · 那些 ACE 仍在文件系统上（本次刻意没撤销）
     *   · 若不写进状态 → **下次运行看不到 → 永久残留**
     *   · 写进去 → 下次运行能正常撤销 → 一次损坏不再导致永久残留
     *
     * 〔为什么这比 codex 好〕
     * codex 解析失败即丢弃全部 → 那些 ACE 永远无法被清理。
     * 我方尽力恢复 → 仍可清理。
     */
    let mut final_paths: Vec<PathBuf> = applied.clone();
    if malformed_rebuilt {
        for p in &previous_paths {
            let k = lexical_path_key(p);
            if !final_paths.iter().any(|q| lexical_path_key(q) == k) {
                final_paths.push(p.clone());
            }
        }
    }

    if final_paths.is_empty() {
        /* 照 codex：空集合 → 删除该 principal 条目（不留空记录） */
        state.principals.remove(principal);
    } else {
        /* 排序后存（确定性） */
        let mut sorted = final_paths;
        sorted.sort();
        sorted.dedup();
        state.principals.insert(
            principal.to_string(),
            PrincipalState {
                sid: principal_sid.map(|s| s.to_string()),
                paths: sorted,
                updated_at: Some(iso8601_now()),
            },
        );
    }
    state.version = DENY_READ_STATE_VERSION;

    save_state(state_path, &state)?;

    Ok(SyncOutcome {
        applied,
        revoked,
        apply_failures,
        revoke_failures,
        malformed_rebuilt,
    })
}

/* ────────────────────────────────────────────────────────────
 * 状态读写（照 codex 的安全加固）
 * ──────────────────────────────────────────────────────────── */

/// 读状态。返回 `(状态, 是否因畸形而重建)`。
///
/// 来源：codex `deny_read_state.rs:80`（`load_state`）
///
/// 〔codex 的三个加固（我方照抄 + 简化）〕
///   ① `FILE_FLAG_OPEN_REPARSE_POINT` —— 不跟随 reparse point
///   ② `validate_state_file` —— 拒 reparse、拒多链接
///   ③ 2 秒稳定窗口 —— 让并发写入者完成
///
/// 〔我方简化的部分〕
/// codex 用裸 `windows_sys` + `OpenOptions::share_mode`。
/// 我方用 `std::fs::metadata` 做属性检查（跨平台可测），
/// 并把 reparse 检查交给 A10 的 `open_no_reparse`（已有）。
/// → 本函数只做「读 + 解析 + 畸形判定」，把安全打开留给调用方组合。
pub fn load_state(path: &Path) -> (PersistentDenyReadAclState, bool) {
    let text = match std::fs::read_to_string(path) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            /* 不存在 → 空状态，不算畸形 */
            return (PersistentDenyReadAclState::default(), false);
        }
        Err(_) => {
            /* 读失败（权限/IO）→ 视为畸形 → 重建但不撤销 */
            return (PersistentDenyReadAclState::default(), true);
        }
    };

    if text.trim().is_empty() {
        /* 空文件 → 畸形（installation 未完成，参照 I4 的语义） */
        return (PersistentDenyReadAclState::default(), true);
    }

    match serde_json::from_str::<PersistentDenyReadAclState>(&text) {
        Ok(s) => (s, false),
        Err(_) => {
            /*
             * ★★★ 「尽力恢复」（我方相对 codex 的改进）
             *
             * 〔codex 的做法〕
             * 解析失败 → 返回 `default()`（**全部丢弃**）。
             *
             * 〔我方的做法〕
             * 先尝试**只解析 principals 字段**（用更宽松的值类型）。
             * 若能救出部分历史路径 → 那些是「**确实知道**的历史限制」，
             * 可以安全撤销 → 让 `!malformed_rebuilt` 守卫有实际意义。
             *
             * 〔为什么这仍然安全〕
             * 救不出来的一律当「未知」→ 不撤销 → 残留但安全（照 codex 语义）。
             * 救出来的仅用于**撤销**（不会用来「保留」当前策略之外的 ACE）。
             *
             * 〔为什么值得做〕
             * 若状态文件因为某个新字段类型错误而解析失败，
             * codex 会丢弃全部 → 旧的 deny-read ACE **永久残留且无法清理**。
             * 我方尽力救出 → 能清理 → 用户不会遇到「配置改了但还禁读」。
             */
            let recovered = recover_principals(&text);
            (
                PersistentDenyReadAclState {
                    version: DENY_READ_STATE_VERSION,
                    principals: recovered,
                },
                true,
            )
        }
    }
}

/// 尽力从畸形 JSON 中恢复 `principals`。
///
/// 〔为什么用「宽松值」二次解析〕
/// 主结构解析失败**通常**是因为：
///   · 某个新字段类型不符（如 `version` 变成字符串）
///   · 某个 principal 记录多了不要的字段 / 少了必填字段
/// 而 `principals` 里的路径列表往往**仍然有效**。
///
/// → 用 `serde_json::Value` 逐层取值，只救「形状正确」的部分。
///
/// 〔安全边界〕
/// 救出的路径**只用于撤销**（`sync_deny_read_acls` 里 malformed 分支不撤销 →
/// 等等，这里要澄清：malformed 时我们**仍然不撤销**，但会把救出的路径
/// 合并进新状态，让**下一次**运行能正常撤销它们）。
fn recover_principals(text: &str) -> BTreeMap<String, PrincipalState> {
    let mut out: BTreeMap<String, PrincipalState> = BTreeMap::new();

    let root: serde_json::Value = match serde_json::from_str(text) {
        Ok(v) => v,
        Err(_) => return out,
    };

    let Some(principals) = root.get("principals").and_then(|v| v.as_object()) else {
        return out;
    };

    for (name, rec) in principals {
        /*
         * 每条记录支持两种形状：
         *   ① 数组形式（codex 原格式）：["C:\\a", "C:\\b"]
         *   ② 对象形式（我方格式）：{ "sid": ..., "paths": [...], "updated_at": ... }
         * → 两种都尝试，只要拿到非空路径列表就收。
         */
        let mut paths: Vec<PathBuf> = Vec::new();
        let mut sid: Option<String> = None;
        let mut updated_at: Option<String> = None;

        match rec {
            serde_json::Value::Array(items) => {
                for it in items {
                    if let Some(s) = it.as_str() {
                        paths.push(PathBuf::from(s));
                    }
                }
            }
            serde_json::Value::Object(obj) => {
                sid = obj.get("sid").and_then(|v| v.as_str()).map(|s| s.to_string());
                updated_at = obj
                    .get("updated_at")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string());
                if let Some(arr) = obj.get("paths").and_then(|v| v.as_array()) {
                    for it in arr {
                        if let Some(s) = it.as_str() {
                            paths.push(PathBuf::from(s));
                        }
                    }
                }
            }
            _ => {}
        }

        if !paths.is_empty() {
            out.insert(
                name.clone(),
                PrincipalState {
                    sid,
                    paths,
                    updated_at,
                },
            );
        }
    }

    out
}

/// 写状态（**原子写**）。
///
/// 来源：codex `deny_read_state.rs:117`（`store_state`）
///
/// 〔★★ 为什么必须原子写〕
/// codex 的做法是「打开 + write_all + set_len」—— **不是原子的**。
/// 若写到一半崩溃 → 留下半个 JSON → 下次判畸形 → 重建 → **丢失所有历史**。
///
/// 我方用「写临时文件 + 重命名」：
///   · 重命名在同卷上是原子的
///   · 崩溃时要么是旧文件、要么是新文件，不会是半个
///
/// 〔这是相对 codex 的真实改进〕
/// 设计文档 §4.3 已列为改进项。
pub fn save_state(path: &Path, state: &PersistentDenyReadAclState) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(state)
        .map_err(|e| format!("序列化 deny-read 状态失败: {e}"))?;

    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("创建状态目录 {} 失败: {e}", parent.display()))?;
    }

    let tmp = path.with_extension("json.tmp");

    /* 写临时文件 */
    std::fs::write(&tmp, &bytes)
        .map_err(|e| format!("写临时状态文件 {} 失败: {e}", tmp.display()))?;

    /* 重命名（同卷原子） */
    std::fs::rename(&tmp, path).map_err(|e| {
        /* 清理临时文件（尽力而为） */
        let _ = std::fs::remove_file(&tmp);
        format!("原子重命名 {} → {} 失败: {e}", tmp.display(), path.display())
    })?;

    Ok(())
}

/// 状态文件的路径。
///
/// 来源：codex `deny_read_state.rs:41`（`sandbox_dir(codex_home).join(...)`）
pub fn deny_read_state_path(home: &Path) -> PathBuf {
    home.join(crate::setup_marker::SANDBOX_DIRNAME)
        .join(DENY_READ_STATE_FILENAME)
}

/* ────────────────────────────────────────────────────────────
 * 「该授哪些 / 该撤哪些」纯计算（可独立测试）
 * ──────────────────────────────────────────────────────────── */

/// 差异计算：给定新旧集合，算出该加、该撤、以及保留的。
///
/// 〔为什么单独抽出来〕
/// 这是 A7 的**核心逻辑**，且纯函数（无 IO、无 ACL）。
/// 单独抽出能穷举边界。
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct PathDiff {
    /// 需要新增的（在 desired 不在 previous）。
    pub to_add: Vec<PathBuf>,
    /// 需要撤销的（在 previous 不在 desired）。
    pub to_revoke: Vec<PathBuf>,
    /// 两者都有（保留，但可以「刷新」ACE）。
    pub to_keep: Vec<PathBuf>,
}

/// 算路径差异（**用词法键比较**）。
///
/// 来源：codex `deny_read_state.rs:58-66`（`desired_keys` + `contains` 循环）
///
/// 〔★★ 为什么必须用 `lexical_path_key`〕
/// 若用 `PathBuf ==`：
///   · `C:\ws\.env` 与 `c:\WS\.env` 判不同 → 每次运行都「加一个、撤一个」→ 抖动
///   · `C:\ws\a\..\.env` 与 `C:\ws\.env` 判不同 → 同样抖动
pub fn compute_diff(previous: &[PathBuf], desired: &[PathBuf]) -> PathDiff {
    let prev_keys: BTreeMap<String, &PathBuf> = previous
        .iter()
        .map(|p| (lexical_path_key(p), p))
        .collect();
    let des_keys: BTreeMap<String, &PathBuf> = desired
        .iter()
        .map(|p| (lexical_path_key(p), p))
        .collect();

    let mut to_add = Vec::new();
    let mut to_keep = Vec::new();
    for (k, p) in &des_keys {
        if prev_keys.contains_key(k) {
            to_keep.push((*p).clone());
        } else {
            to_add.push((*p).clone());
        }
    }

    let mut to_revoke = Vec::new();
    for (k, p) in &prev_keys {
        if !des_keys.contains_key(k) {
            to_revoke.push((*p).clone());
        }
    }

    /* 确定性顺序 */
    to_add.sort();
    to_revoke.sort();
    to_keep.sort();

    PathDiff {
        to_add,
        to_revoke,
        to_keep,
    }
}

fn iso8601_now() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0) as i64;
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let (h, mi, s) = ((rem / 3600) as u32, ((rem % 3600) / 60) as u32, (rem % 60) as u32);

    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let mo = if mp < 10 { (mp + 3) as u32 } else { (mp - 9) as u32 };
    let y = if mo <= 2 { y + 1 } else { y };

    format!("{y:04}-{mo:02}-{d:02}T{h:02}:{mi:02}:{s:02}Z")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    /* ── 词法键 ── */

    #[test]
    fn key_lowercases() {
        assert_eq!(
            lexical_path_key(Path::new(r"C:\WS\.ENV")),
            lexical_path_key(Path::new(r"c:\ws\.env")),
            "★ 大小写不敏感（Windows 语义）"
        );
    }

    #[test]
    fn key_normalizes_forward_slashes() {
        assert_eq!(
            lexical_path_key(Path::new(r"C:\ws\.env")),
            lexical_path_key(Path::new("C:/ws/.env")),
        );
    }

    #[test]
    fn key_collapses_dot() {
        assert_eq!(
            lexical_path_key(Path::new(r"C:\ws\.\.env")),
            lexical_path_key(Path::new(r"C:\ws\.env")),
            "★ `.` 组件必须被折叠"
        );
    }

    #[test]
    fn key_collapses_dotdot() {
        assert_eq!(
            lexical_path_key(Path::new(r"C:\ws\sub\..\.env")),
            lexical_path_key(Path::new(r"C:\ws\.env")),
            "★★ `..` 必须被折叠（否则同一文件两个键 → 抖动）"
        );
    }

    #[test]
    fn key_strips_trailing_separator() {
        assert_eq!(
            lexical_path_key(Path::new(r"C:\ws\")),
            lexical_path_key(Path::new(r"C:\ws")),
        );
    }

    #[test]
    fn key_keeps_different_paths_different() {
        assert_ne!(
            lexical_path_key(Path::new(r"C:\ws\a.env")),
            lexical_path_key(Path::new(r"C:\ws\b.env")),
        );
    }

    #[test]
    fn key_does_not_resolve_parent_below_root() {
        /*
         * `C:\..` 不该退化成空（那会变成相对路径）。
         * 弹出时保留盘符根。
         */
        let k = lexical_path_key(Path::new(r"C:\..\ws"));
        assert!(k.contains('c'), "盘符必须保留，实际 {k}");
        assert!(k.contains("ws"), "尾部组件必须保留，实际 {k}");
    }

    /* ── 差异计算 ── */

    #[test]
    fn diff_all_new() {
        let d = compute_diff(&[], &[PathBuf::from(r"C:\a")]);
        assert_eq!(d.to_add, vec![PathBuf::from(r"C:\a")]);
        assert!(d.to_revoke.is_empty());
        assert!(d.to_keep.is_empty());
    }

    #[test]
    fn diff_all_stale() {
        let d = compute_diff(&[PathBuf::from(r"C:\a")], &[]);
        assert!(d.to_add.is_empty());
        assert_eq!(d.to_revoke, vec![PathBuf::from(r"C:\a")]);
    }

    #[test]
    fn diff_keep() {
        let d = compute_diff(&[PathBuf::from(r"C:\a")], &[PathBuf::from(r"C:\a")]);
        assert_eq!(d.to_keep, vec![PathBuf::from(r"C:\a")]);
        assert!(d.to_add.is_empty());
        assert!(d.to_revoke.is_empty());
    }

    #[test]
    fn diff_mixed() {
        let d = compute_diff(
            &[PathBuf::from(r"C:\old"), PathBuf::from(r"C:\same")],
            &[PathBuf::from(r"C:\same"), PathBuf::from(r"C:\new")],
        );
        assert_eq!(d.to_add, vec![PathBuf::from(r"C:\new")]);
        assert_eq!(d.to_revoke, vec![PathBuf::from(r"C:\old")]);
        assert_eq!(d.to_keep, vec![PathBuf::from(r"C:\same")]);
    }

    #[test]
    fn diff_uses_lexical_key_not_raw_bytes() {
        /*
         * ★★ 关键：大小写不同但同一文件 → 必须判为 keep（不是 add+revoke）
         */
        let d = compute_diff(&[PathBuf::from(r"C:\WS\A.ENV")], &[PathBuf::from(r"c:\ws\a.env")]);
        assert!(
            d.to_add.is_empty() && d.to_revoke.is_empty(),
            "★★ 大小写差异必须判为 keep，否则每次运行都抖动。实际: add={:?} revoke={:?}",
            d.to_add,
            d.to_revoke
        );
        assert_eq!(d.to_keep.len(), 1);
    }

    #[test]
    fn diff_handles_duplicates_in_previous() {
        let d = compute_diff(
            &[PathBuf::from(r"C:\a"), PathBuf::from(r"c:\A")],
            &[PathBuf::from(r"C:\a")],
        );
        /* 两个旧键词法相同 → BTreeMap 去重成 1 个 */
        assert!(d.to_revoke.is_empty(), "重复项去重后不该撤销");
        assert_eq!(d.to_keep.len(), 1);
    }

    #[test]
    fn diff_is_deterministic() {
        let a = compute_diff(
            &[PathBuf::from(r"C:\z"), PathBuf::from(r"C:\a")],
            &[PathBuf::from(r"C:\m"), PathBuf::from(r"C:\b")],
        );
        let b = compute_diff(
            &[PathBuf::from(r"C:\a"), PathBuf::from(r"C:\z")],
            &[PathBuf::from(r"C:\b"), PathBuf::from(r"C:\m")],
        );
        assert_eq!(a, b, "★ 输出顺序必须与输入顺序无关");
    }

    /* ── Mock AclOps ── */

    struct MockOps {
        /// 哪些路径「不存在」
        missing: RefCell<BTreeSet<String>>,
        /// 哪些路径「应用失败」
        fail_apply: RefCell<BTreeSet<String>>,
        /// 哪些路径「撤销失败」
        fail_revoke: RefCell<BTreeSet<String>>,
        /// 调用记录
        calls: RefCell<Vec<String>>,
    }

    impl MockOps {
        fn new() -> Self {
            Self {
                missing: RefCell::new(BTreeSet::new()),
                fail_apply: RefCell::new(BTreeSet::new()),
                fail_revoke: RefCell::new(BTreeSet::new()),
                calls: RefCell::new(Vec::new()),
            }
        }
        fn missing(mut self, p: &str) -> Self {
            self.missing.borrow_mut().insert(p.to_string());
            self
        }
        fn fail_apply(mut self, p: &str) -> Self {
            self.fail_apply.borrow_mut().insert(p.to_string());
            self
        }
        fn fail_revoke(mut self, p: &str) -> Self {
            self.fail_revoke.borrow_mut().insert(p.to_string());
            self
        }
    }

    impl AclOps for MockOps {
        fn apply_deny_read(&mut self, path: &Path, _principal: &str) -> AclOpOutcome {
            let s = path.to_string_lossy().into_owned();
            self.calls.borrow_mut().push(format!("apply:{s}"));
            if self.missing.borrow().contains(&s) {
                return AclOpOutcome::NotFound;
            }
            if self.fail_apply.borrow().contains(&s) {
                return AclOpOutcome::Failed {
                    error: "mock 失败".to_string(),
                };
            }
            AclOpOutcome::Ok
        }
        fn revoke_deny_read(&mut self, path: &Path, _principal: &str) -> AclOpOutcome {
            let s = path.to_string_lossy().into_owned();
            self.calls.borrow_mut().push(format!("revoke:{s}"));
            if self.fail_revoke.borrow().contains(&s) {
                return AclOpOutcome::Failed {
                    error: "mock 撤销失败".to_string(),
                };
            }
            AclOpOutcome::Ok
        }
    }

    fn tmp_state(tag: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!("jlc-a7-{}-{}.json", tag, std::process::id()));
        let _ = std::fs::remove_file(&p);
        /* 清理可能的 tmp 残留 */
        let _ = std::fs::remove_file(p.with_extension("json.tmp"));
        p
    }

    /* ── 同步：核心顺序 ── */

    #[test]
    fn sync_applies_then_revokes() {
        /*
         * ★★★ 这是本模块最重要的测试：顺序必须是「先应用，再撤销」。
         * 源码注释：apply the new desired set first, and only then revoke stale paths
         */
        let state = tmp_state("order");
        let mut ops = MockOps::new();

        /* 第一次：授 C:\old */
        let r1 = sync_deny_read_acls(
            &state,
            "P1",
            Some("S-1-5-21-1"),
            &[PathBuf::from(r"C:\old")],
            &mut ops,
        )
        .expect("第一次同步应成功");
        assert_eq!(r1.applied, vec![PathBuf::from(r"C:\old")]);

        /* 第二次：改为 C:\new（old 应被撤销） */
        let r2 = sync_deny_read_acls(
            &state,
            "P1",
            Some("S-1-5-21-1"),
            &[PathBuf::from(r"C:\new")],
            &mut ops,
        )
        .expect("第二次同步应成功");

        assert_eq!(r2.applied, vec![PathBuf::from(r"C:\new")]);
        assert_eq!(r2.revoked, vec![PathBuf::from(r"C:\old")]);

        /* ★★★ 顺序断言：apply:new 必须早于 revoke:old */
        let calls = ops.calls.borrow().clone();
        let apply_idx = calls.iter().position(|c| c == r"apply:C:\new").expect("应有 apply");
        let revoke_idx = calls.iter().position(|c| c == r"revoke:C:\old").expect("应有 revoke");
        assert!(
            apply_idx < revoke_idx,
            "★★★ 必须先应用新的（idx={apply_idx}）再撤销旧的（idx={revoke_idx}），实际调用: {calls:?}"
        );

        let _ = std::fs::remove_file(&state);
    }

    #[test]
    fn sync_keeps_unchanged_paths() {
        let state = tmp_state("keep");
        let mut ops = MockOps::new();

        sync_deny_read_acls(&state, "P", None, &[PathBuf::from(r"C:\a")], &mut ops).unwrap();
        let r2 = sync_deny_read_acls(&state, "P", None, &[PathBuf::from(r"C:\a")], &mut ops).unwrap();

        assert_eq!(r2.applied, vec![PathBuf::from(r"C:\a")]);
        assert!(
            r2.revoked.is_empty(),
            "★★ 未变的路径不该撤销（否则抖动）"
        );

        let _ = std::fs::remove_file(&state);
    }

    #[test]
    fn sync_case_insensitive_keeps() {
        let state = tmp_state("case");
        let mut ops = MockOps::new();

        sync_deny_read_acls(&state, "P", None, &[PathBuf::from(r"C:\WS\A.ENV")], &mut ops).unwrap();
        let r2 =
            sync_deny_read_acls(&state, "P", None, &[PathBuf::from(r"c:\ws\a.env")], &mut ops).unwrap();

        assert!(
            r2.revoked.is_empty(),
            "★★ 大小写差异不该导致撤销，实际撤销: {:?}",
            r2.revoked
        );

        let _ = std::fs::remove_file(&state);
    }

    /* ── 顺序：状态损坏时不撤销 ── */

    #[test]
    fn malformed_state_is_rebuilt_without_revoking() {
        /*
         * ★★★ 照 codex 注释：
         *   "Malformed bookkeeping is rebuilt after applying current denies.
         *    Unknown historical restrictions cannot safely be revoked and remain in place."
         */
        let state = tmp_state("malformed");
        std::fs::write(&state, "{ 这不是合法 JSON }").unwrap();

        let mut ops = MockOps::new();
        let r = sync_deny_read_acls(
            &state,
            "P",
            None,
            &[PathBuf::from(r"C:\new")],
            &mut ops,
        )
        .expect("畸形状态下同步仍应成功");

        assert!(r.malformed_rebuilt, "★ 应标记为畸形重建");
        assert_eq!(r.applied, vec![PathBuf::from(r"C:\new")]);
        assert!(
            r.revoked.is_empty(),
            "★★★ 畸形状态时**不该撤销任何东西**（不知道历史），实际撤销: {:?}",
            r.revoked
        );
        /* 调用序列里不该有 revoke */
        let calls = ops.calls.borrow().clone();
        assert!(
            !calls.iter().any(|c| c.starts_with("revoke:")),
            "★★ 畸形时不该调用 revoke，实际: {calls:?}"
        );

        let _ = std::fs::remove_file(&state);
    }

    #[test]
    fn malformed_with_recoverable_paths_does_not_revoke_but_preserves_them() {
        /*
         * ★★★ 这个测试补的是破坏验证场景② 暴露的缺口。
         *
         * 〔缺口本质〕
         * 原测试写的畸形内容是 "{ 这不是合法 JSON }" —— 完全不可解析
         * → load_state 返回 default（principals 空）
         * → previous_paths 空
         * → 撤销循环遍历空列表
         * → **即使去掉 `!malformed_rebuilt` 守卫也观测不到差异**
         *
         * 〔本测试构造「可恢复的畸形」〕
         * JSON 结构正确但**主结构解析失败**（如 version 是字符串），
         * 而 principals 里的路径仍能提取 → previous_paths **非空**。
         * → 此时守卫才可观测。
         */
        let state = tmp_state("malformed-recoverable");
        /*
         * version 是字符串（应为数字）→ 主结构解析失败
         * 但 principals 里的路径是合法字符串数组 → 尽力恢复能救出
         */
        std::fs::write(
            &state,
            r#"{
                "version": "应该是个数字",
                "principals": {
                    "P": { "paths": ["C:\\old"] }
                }
            }"#,
        )
        .unwrap();

        /* 先确认：load_state 确实判畸形，但救出了 P 的路径 */
        let (loaded, malformed) = load_state(&state);
        assert!(malformed, "★ version 类型错应判畸形");
        assert!(
            loaded.principals.contains_key("P"),
            "★★ 尽力恢复应救出 principals.P，实际: {:?}",
            loaded.principals.keys().collect::<Vec<_>>()
        );
        assert_eq!(loaded.principals["P"].paths, vec![PathBuf::from(r"C:\old")]);

        /* 现在同步：desired 不含 old → 但畸形状态下**不该撤销** */
        let mut ops = MockOps::new();
        let r = sync_deny_read_acls(
            &state,
            "P",
            None,
            &[PathBuf::from(r"C:\new")],
            &mut ops,
        )
        .expect("同步应成功");

        assert!(r.malformed_rebuilt);
        assert_eq!(r.applied, vec![PathBuf::from(r"C:\new")]);

        /* ★★★ 核心断言：previous 非空，但畸形状态下仍不撤销 */
        let calls = ops.calls.borrow().clone();
        assert!(
            !calls.iter().any(|c| c.starts_with("revoke:")),
            "★★★ 畸形状态即使有可恢复的历史路径也**不该撤销**，实际调用: {calls:?}"
        );
        assert!(r.revoked.is_empty());

        /* ★★ 但救出的路径必须保留在状态里（供下次撤销） */
        let (after, malformed2) = load_state(&state);
        assert!(!malformed2, "写完应是合法状态");
        let rec = after.principals.get("P").expect("P 应还在");
        assert!(
            rec.paths.contains(&PathBuf::from(r"C:\old")),
            "★★ 救出的 C:\\old 必须保留（否则永久残留 ACE），实际: {:?}",
            rec.paths
        );
        assert!(
            rec.paths.contains(&PathBuf::from(r"C:\new")),
            "本次应用的 C:\\new 也应在，实际: {:?}",
            rec.paths
        );

        let _ = std::fs::remove_file(&state);
    }

    #[test]
    fn recovered_paths_can_be_revoked_on_next_run() {
        /*
         * ★★ 承接上一个测试：畸形时救出并保留的路径，
         * **下一次运行**（状态已合法）必须能正常撤销。
         *
         * 这验证了「一次损坏不会导致永久残留」—— 相对 codex 的改进。
         */
        let state = tmp_state("recover-then-revoke");

        /* 造可恢复的畸形状态 */
        std::fs::write(
            &state,
            r#"{
                "version": "bad",
                "principals": { "P": { "paths": ["C:\\orphan"] } }
            }"#,
        )
        .unwrap();

        /* 第一次：畸形 → 不撤销，但保留 orphan */
        let mut ops1 = MockOps::new();
        sync_deny_read_acls(&state, "P", None, &[PathBuf::from(r"C:\new")], &mut ops1).unwrap();
        assert!(
            !ops1.calls.borrow().iter().any(|c| c.starts_with("revoke:")),
            "第一次（畸形）不该撤销"
        );

        /* 第二次：状态已合法 → orphan 应被撤销 */
        let mut ops2 = MockOps::new();
        let r2 = sync_deny_read_acls(&state, "P", None, &[PathBuf::from(r"C:\new")], &mut ops2)
            .unwrap();

        assert!(
            r2.revoked.contains(&PathBuf::from(r"C:\orphan")),
            "★★★ 第二次运行应撤销畸形时救出的 orphan，实际撤销: {:?}",
            r2.revoked
        );

        let _ = std::fs::remove_file(&state);
    }

    #[test]
    fn recover_principals_handles_both_shapes() {
        /* 尽力恢复要支持 codex 的数组形式与我方的对象形式 */
        let text = r#"{
            "version": 999,
            "principals": {
                "codex-style": ["C:\\a", "C:\\b"],
                "ours-style": { "sid": "S-1-5-21-1", "paths": ["C:\\c"] },
                "garbage": 42
            }
        }"#;

        let m = recover_principals(text);
        assert_eq!(m["codex-style"].paths, vec![PathBuf::from(r"C:\a"), PathBuf::from(r"C:\b")]);
        assert_eq!(m["ours-style"].paths, vec![PathBuf::from(r"C:\c")]);
        assert_eq!(m["ours-style"].sid.as_deref(), Some("S-1-5-21-1"));
        assert!(!m.contains_key("garbage"), "无法解析的条目应被丢弃");
    }

    #[test]
    #[test]
    fn recover_principals_returns_empty_on_total_garbage() {
        assert!(recover_principals("not json at all").is_empty());
        assert!(recover_principals("{}").is_empty());
        assert!(recover_principals(r#"{"principals": "not an object"}"#).is_empty());
    }

    #[test]
    fn empty_state_file_is_malformed() {
        let state = tmp_state("empty");
        std::fs::write(&state, "").unwrap();
        let (s, malformed) = load_state(&state);
        assert!(malformed, "★ 空文件必须判畸形");
        assert!(s.principals.is_empty());
        let _ = std::fs::remove_file(&state);
    }

    #[test]
    fn absent_state_is_not_malformed() {
        let state = tmp_state("absent");
        let (s, malformed) = load_state(&state);
        assert!(!malformed, "★ 文件不存在不是畸形（是首次安装）");
        assert!(s.principals.is_empty());
    }

    /* ── 状态内容 ── */

    #[test]
    fn empty_applied_removes_principal_entry() {
        /*
         * 照 codex：`if applied_paths.is_empty() { state.principals.remove(...) }`
         * → 不留空记录（避免状态文件无限增长）
         */
        let state = tmp_state("empty-applied");
        let mut ops = MockOps::new();

        sync_deny_read_acls(&state, "P", None, &[PathBuf::from(r"C:\a")], &mut ops).unwrap();
        let r2 = sync_deny_read_acls(&state, "P", None, &[], &mut ops).unwrap();
        assert!(r2.applied.is_empty());

        let (s, _) = load_state(&state);
        assert!(
            !s.principals.contains_key("P"),
            "★★ 应用集合为空时应删除该 principal 条目，实际: {:?}",
            s.principals.keys().collect::<Vec<_>>()
        );

        let _ = std::fs::remove_file(&state);
    }

    #[test]
    fn state_persists_sid_and_timestamp() {
        let state = tmp_state("sid");
        let mut ops = MockOps::new();
        sync_deny_read_acls(&state, "P", Some("S-1-5-21-99"), &[PathBuf::from(r"C:\a")], &mut ops)
            .unwrap();

        let (s, _) = load_state(&state);
        let rec = s.principals.get("P").expect("应有记录");
        assert_eq!(rec.sid.as_deref(), Some("S-1-5-21-99"));
        assert!(rec.updated_at.is_some(), "应有更新时间");
        assert!(rec.updated_at.as_ref().unwrap().ends_with('Z'));

        let _ = std::fs::remove_file(&state);
    }

    #[test]
    fn state_version_is_written() {
        let state = tmp_state("ver");
        let mut ops = MockOps::new();
        sync_deny_read_acls(&state, "P", None, &[PathBuf::from(r"C:\a")], &mut ops).unwrap();
        let (s, _) = load_state(&state);
        assert_eq!(s.version, DENY_READ_STATE_VERSION);
        let _ = std::fs::remove_file(&state);
    }

    #[test]
    fn multiple_principals_are_independent() {
        let state = tmp_state("multi");
        let mut ops = MockOps::new();

        sync_deny_read_acls(&state, "P1", None, &[PathBuf::from(r"C:\a")], &mut ops).unwrap();
        sync_deny_read_acls(&state, "P2", None, &[PathBuf::from(r"C:\b")], &mut ops).unwrap();

        let (s, _) = load_state(&state);
        assert_eq!(s.principals.len(), 2);
        assert_eq!(s.principals["P1"].paths, vec![PathBuf::from(r"C:\a")]);
        assert_eq!(s.principals["P2"].paths, vec![PathBuf::from(r"C:\b")]);

        let _ = std::fs::remove_file(&state);
    }

    /* ── 失败记录（相对 codex 的改进） ── */

    #[test]
    fn apply_failure_is_recorded_not_silently_ignored() {
        let state = tmp_state("failapply");
        let mut ops = MockOps::new().fail_apply(r"C:\bad");

        let r = sync_deny_read_acls(
            &state,
            "P",
            None,
            &[PathBuf::from(r"C:\bad"), PathBuf::from(r"C:\good")],
            &mut ops,
        )
        .unwrap();

        assert_eq!(r.applied, vec![PathBuf::from(r"C:\good")], "只成功一个");
        assert_eq!(r.apply_failures.len(), 1, "★ 失败必须被记录");
        assert!(r.apply_failures[0].contains("bad"));

        let _ = std::fs::remove_file(&state);
    }

    #[test]
    fn revoke_failure_is_recorded_not_silently_ignored() {
        /*
         * ★★ 这是相对 codex 的核心改进。
         * codex: `let _ = revoke_ace(&path, psid);` —— 失败完全静默。
         * 我方: 记进 revoke_failures，但不阻断。
         */
        let state = tmp_state("failrevoke");
        let mut ops = MockOps::new();

        sync_deny_read_acls(&state, "P", None, &[PathBuf::from(r"C:\old")], &mut ops).unwrap();

        let mut ops2 = MockOps::new().fail_revoke(r"C:\old");
        let r = sync_deny_read_acls(&state, "P", None, &[], &mut ops2).unwrap();

        assert!(
            r.revoked.is_empty(),
            "撤销失败时不该计入 revoked"
        );
        assert_eq!(r.revoke_failures.len(), 1, "★★ 撤销失败必须被记录（codex 是静默的）");
        assert!(r.revoke_failures[0].contains("old"));

        let _ = std::fs::remove_file(&state);
    }

    #[test]
    fn missing_path_is_recorded_and_not_applied() {
        /*
         * ★ 我方不物化不存在的路径（与 codex 不同，见设计 §4.5）。
         * 路径不存在 → 记录为失败 + 不计入 applied。
         */
        let state = tmp_state("missing");
        let mut ops = MockOps::new().missing(r"C:\nope");

        let r = sync_deny_read_acls(&state, "P", None, &[PathBuf::from(r"C:\nope")], &mut ops)
            .unwrap();

        assert!(r.applied.is_empty(), "★ 不存在的路径不该计入 applied");
        assert_eq!(r.apply_failures.len(), 1);
        assert!(
            r.apply_failures[0].contains("不物化"),
            "错误应解释为何不物化，实际: {}",
            r.apply_failures[0]
        );

        /* 状态里不该记录它 */
        let (s, _) = load_state(&state);
        assert!(!s.principals.contains_key("P"));

        let _ = std::fs::remove_file(&state);
    }

    /* ── 原子写 ── */

    #[test]
    fn save_creates_parent_dirs() {
        let dir = std::env::temp_dir().join(format!("jlc-a7-dir-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let path = dir.join("nested").join("state.json");

        let mut s = PersistentDenyReadAclState::default();
        s.principals.insert(
            "P".to_string(),
            PrincipalState {
                sid: None,
                paths: vec![PathBuf::from(r"C:\a")],
                updated_at: None,
            },
        );

        save_state(&path, &s).expect("应能创建父目录并写入");
        assert!(path.exists());

        let (back, malformed) = load_state(&path);
        assert!(!malformed);
        assert_eq!(back.principals.len(), 1);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn save_is_atomic_no_tmp_left() {
        let state = tmp_state("atomic");
        let mut ops = MockOps::new();
        sync_deny_read_acls(&state, "P", None, &[PathBuf::from(r"C:\a")], &mut ops).unwrap();

        let tmp = state.with_extension("json.tmp");
        assert!(
            !tmp.exists(),
            "★★ 原子写成功后不该留下临时文件，实际存在: {}",
            tmp.display()
        );

        let _ = std::fs::remove_file(&state);
    }

    #[test]
    fn save_does_not_clobber_target_when_staging_fails() {
        /*
         * ★★★ 这个测试补的是破坏验证场景⑦ 暴露的缺口。
         *
         * 〔原测试为什么抓不到〕
         * `save_is_atomic_no_tmp_left` 只断言「成功路径不留 tmp」。
         * 非原子写（直接 write(path)）**从不创建 tmp** → 该断言永远通过。
         * → 无法区分原子与非原子。
         *
         * 〔本测试怎么区分〕
         * 造一个**写临时文件会失败**的环境：
         *   目标路径的父目录里，先建一个**同名但为目录**的 `state.json.tmp`
         *   → `std::fs::write(&tmp, ...)` 失败（是目录）
         *   → 原子写：失败发生在 rename 之前 → **目标文件保持旧内容**
         *   → 非原子写：直接写目标 → **目标文件被覆盖**
         *
         * → 断言：目标文件内容保持不变。
         */
        let dir = std::env::temp_dir().join(format!("jlc-a7-atomic-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let path = dir.join("state.json");
        let tmp = path.with_extension("json.tmp");

        /* ① 先写一个合法的旧状态 */
        let mut old = PersistentDenyReadAclState::default();
        old.principals.insert(
            "OLD".to_string(),
            PrincipalState {
                sid: None,
                paths: vec![PathBuf::from(r"C:\old")],
                updated_at: None,
            },
        );
        save_state(&path, &old).expect("首次写应成功");
        let old_text = std::fs::read_to_string(&path).unwrap();
        assert!(old_text.contains("OLD"));

        /* ② 把 tmp 路径占成**目录** → 写 tmp 必失败 */
        std::fs::create_dir(&tmp).expect("建占位目录");

        /* ③ 尝试写入新状态 → 应失败 */
        let mut new = PersistentDenyReadAclState::default();
        new.principals.insert(
            "NEW".to_string(),
            PrincipalState {
                sid: None,
                paths: vec![PathBuf::from(r"C:\new")],
                updated_at: None,
            },
        );
        let r = save_state(&path, &new);
        assert!(r.is_err(), "★ tmp 被占成目录时写应失败");

        /* ★★★ 核心断言：目标文件必须保持旧内容（未被破坏） */
        let after = std::fs::read_to_string(&path).unwrap();
        assert_eq!(
            after, old_text,
            "★★★ 原子写失败时目标文件必须**保持旧内容**（非原子写会覆盖它）"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn save_overwrites_existing_atomically() {
        let state = tmp_state("overwrite");
        let mut ops = MockOps::new();

        sync_deny_read_acls(&state, "P", None, &[PathBuf::from(r"C:\a")], &mut ops).unwrap();
        sync_deny_read_acls(&state, "P", None, &[PathBuf::from(r"C:\b")], &mut ops).unwrap();

        let (s, _) = load_state(&state);
        assert_eq!(s.principals["P"].paths, vec![PathBuf::from(r"C:\b")]);

        let _ = std::fs::remove_file(&state);
    }

    /* ── 状态路径 ── */

    #[test]
    fn state_path_is_under_sandbox_dir() {
        let p = deny_read_state_path(Path::new(r"C:\home"));
        assert_eq!(
            p,
            PathBuf::from(r"C:\home\.sandbox\deny_read_acl_state.json")
        );
    }

    /* ── AclOpOutcome ── */

    #[test]
    fn outcome_semantics() {
        assert!(AclOpOutcome::Ok.is_ok());
        assert!(AclOpOutcome::NotFound.is_effectively_ok());
        assert!(!AclOpOutcome::Failed { error: "x".into() }.is_effectively_ok());
        assert!(!AclOpOutcome::Denied { error: "x".into() }.is_effectively_ok());
    }

    /* ── 去重 ── */

    #[test]
    fn duplicate_desired_paths_applied_once() {
        let state = tmp_state("dup");
        let mut ops = MockOps::new();

        let r = sync_deny_read_acls(
            &state,
            "P",
            None,
            &[PathBuf::from(r"C:\a"), PathBuf::from(r"c:\A")],
            &mut ops,
        )
        .unwrap();

        assert_eq!(r.applied.len(), 1, "★ 词法相同的重复项应只应用一次");

        let calls = ops.calls.borrow().clone();
        let apply_count = calls.iter().filter(|c| c.starts_with("apply:")).count();
        assert_eq!(apply_count, 1, "★ 实际调用应只有一次，实际: {calls:?}");

        let _ = std::fs::remove_file(&state);
    }
}
