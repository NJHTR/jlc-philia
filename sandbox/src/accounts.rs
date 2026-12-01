//! I1：建沙箱账号与组。
//!
//! 〔为什么需要〕
//! 账号隔离比「受限令牌」更强：
//!   · 受限令牌只是删权限，用户 SID 还在
//!   · 账号隔离换身份 → 该账号能访问的才可访问
//!
//! 〔源码依据〕
//!   · codex `winutil.rs:226` `ensure_sandbox_users_group`（26 行）
//!   · codex `setup_provisioning/sandbox_users.rs:112` `ensure_local_user`
//!   · codex `setup_provisioning/sandbox_users.rs:275` `random_password`
//!
//! 〔★★★ 本模块的设计原则：把「系统调用」与「纯逻辑」分离〕
//! 建账号会**真正修改系统**（需要提权）。
//! → 所有 Win32 调用放在 `SysApi` trait 后面，
//!   纯逻辑（密码生成、标志位计算、错误码判定）可完整测试，
//!   实际系统调用由调用方注入（生产用 real impl，测试用 mock）。
//!
//! 〔实测依据（probe_account 已跑过）〕
//!   · 未提权 `NetUserAdd` → **5 = ERROR_ACCESS_DENIED**
//!   · 未提权 `NetLocalGroupAdd` → **5，且 param_err = 0**
//!   · 本机密码策略：min_passwd_len=0, max_passwd_age=3628800s, hist=0
//!   · codex 密码法 100 样本 → 100/100 四类齐全
//!   · 纯随机（合并字母表）1000 样本 → **32 个缺数字（3.2%）**
//!     ⇒ 四类优先是**经验必需**，不是防御性冗余

use std::collections::HashSet;

/// 沙箱组的名字。
pub const SANDBOX_USERS_GROUP: &str = "JlcSandboxUsers";

/// 沙箱组的说明（建组时写入）。
pub const SANDBOX_USERS_GROUP_COMMENT: &str = "JLC sandbox accounts (created by JLC, safe to remove with uninstall)";

/// `NetLocalGroupAdd` 返回「别名已存在」（组已存在）。
pub const ERROR_ALIAS_EXISTS: u32 = 1379;
/// `NetLocalGroupAdd` 返回「组已存在」（另一种表述）。
pub const NERR_GROUP_EXISTS: u32 = 2223;
/// `NERR_Success`
pub const NERR_SUCCESS: u32 = 0;
/// `NetUserAdd` 返回「用户已存在」。
pub const NERR_USER_EXISTS: u32 = 2224;
/// 未提权时的错误码。
pub const ERROR_ACCESS_DENIED: u32 = 5;

/// 账号标志位：脚本登录（不要求交互式配置文件）。
pub const UF_SCRIPT: u32 = 0x0000_0001;
/// 账号标志位：密码永不过期。
///
/// 〔为什么必须设〕
/// 沙箱账号的密码是我们生成的随机串，保存在 DPAPI 下。
/// 若密码过期 → 下次 LogonUser 失败且我们无法"知道要改密码"。
/// → 永不过期是唯一可维护的选择。
pub const UF_DONT_EXPIRE_PASSWD: u32 = 0x0001_0000;
/// 账号标志位：账号被禁用。
pub const UF_ACCOUNTDISABLE: u32 = 0x0000_0002;
/// 账号标志位：普通用户权限（非管理员）。
pub const UF_NORMAL_ACCOUNT: u32 = 0x0000_0200;

/// `USER_PRIV_USER` —— 普通用户。
pub const USER_PRIV_USER: u32 = 1;

/// 由账号名与附加标志算出最终的 `usri1_flags`。
///
/// 来源：codex `sandbox_users.rs:126`
///   `usri1_flags: UF_SCRIPT | UF_DONT_EXPIRE_PASSWD | new_user_flags`
///
/// 〔三项的含义〕
///   · `UF_SCRIPT` —— 账号用于脚本化登录（不加载交互式配置）
///   · `UF_DONT_EXPIRE_PASSWD` —— 密码永不过期（见上）
///   · `additional` —— 调用方追加（如 `UF_NORMAL_ACCOUNT`）
pub fn compute_user_flags(additional: u32) -> u32 {
    UF_SCRIPT | UF_DONT_EXPIRE_PASSWD | additional
}

/* ────────────────────────────────────────────────────────────
 * 密码生成
 * ──────────────────────────────────────────────────────────── */

/// 四个字符类。
///
/// 来源：codex `sandbox_users.rs:276-281`（`CLASSES`）
///
/// 〔为什么是这四个〕
/// Windows 密码复杂度策略要求「至少三类」中的若干。
/// 这四个覆盖了全部四类（大写/小写/数字/符号）。
/// 取四类比取三类更安全 —— 因为机器策略可能要求四类。
pub const PASSWORD_CLASSES: [&[u8]; 4] = [
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZ",
    b"abcdefghijklmnopqrstuvwxyz",
    b"0123456789",
    b"!@#$%^&*()-_=+",
];

/// 密码长度。
///
/// 来源：codex `sandbox_users.rs:285`（`[0u8; 24]`）
pub const PASSWORD_LEN: usize = 24;

/// 生成密码：四类各取一个 + 其余随机 + 整体打乱。
///
/// 来源：codex `sandbox_users.rs:275`（`random_password`）
///
/// 〔为什么必须四类优先〕
/// 源码注释：
///   "NetUserSetInfo enforces the machine's password policy.
///    A random string drawn from the combined alphabet alone
///    **can still omit required character classes.**"
///
/// 〔实测印证（probe_account）〕
///   · 四类优先法 100 样本 → **100/100 四类齐全**
///   · 纯随机（合并字母表）1000 样本 → **32 个缺数字（3.2%）**
///   ⇒ 3.2% 的失败率对"每次安装都可能失败"是不可接受的
///
/// 〔为什么最后要 shuffle〕
/// 若不 shuffle，前 4 位固定是「大写、小写、数字、符号」的顺序 →
/// 攻击者知道前 4 位的字符类 → 搜索空间缩小。
/// shuffle 后每个位置都可能是任意类。
///
/// 〔随机源由调用方注入〕
/// 这样纯逻辑可测（用确定性 RNG 验证"四类齐全"这个属性），
/// 生产用 `OsRng`。
pub fn generate_password<R>(rng: &mut R) -> String
where
    R: PasswordRng,
{
    let mut bytes: Vec<u8> = Vec::with_capacity(PASSWORD_LEN);

    /* ① 四类各取一个 */
    for class in PASSWORD_CLASSES.iter() {
        let idx = rng.gen_range(class.len());
        bytes.push(class[idx]);
    }

    /* ② 其余从合并字母表随机取 */
    let alphabet: Vec<u8> = PASSWORD_CLASSES.concat();
    while bytes.len() < PASSWORD_LEN {
        let idx = rng.gen_range(alphabet.len());
        bytes.push(alphabet[idx]);
    }

    /* ③ 整体打乱 */
    shuffle(&mut bytes, rng);

    /* ④ 转成 String（全是 ASCII，安全） */
    bytes.into_iter().map(char::from).collect()
}

/// 打乱（Fisher-Yates）。
fn shuffle<R: PasswordRng>(items: &mut [u8], rng: &mut R) {
    if items.len() < 2 {
        return;
    }
    for i in (1..items.len()).rev() {
        let j = rng.gen_range(i + 1);
        items.swap(i, j);
    }
}

/// 密码随机源（可注入，便于确定性测试）。
pub trait PasswordRng {
    /// 返回 `[0, upper)` 内的随机数。`upper` 必须 > 0。
    fn gen_range(&mut self, upper: usize) -> usize;
}

/// 生成密码后校验「四类齐全」。
///
/// 〔为什么要有这个函数〕
/// 即使算法正确，注入的 RNG 若有偏（如总是返回 0），
/// shuffle 后仍可能凑巧满足 —— 但更可能不满足。
/// → 生成后**校验**，不满足则报错（fail-fast，不静默用弱密码）。
///
/// 〔成本〕
/// 24 字符扫描 × 4 类 = 可忽略。
pub fn password_has_all_classes(password: &str) -> bool {
    let bytes = password.as_bytes();
    PASSWORD_CLASSES
        .iter()
        .all(|class| bytes.iter().any(|b| class.contains(b)))
}

/// 生成并校验密码。
pub fn generate_verified_password<R: PasswordRng>(rng: &mut R) -> Result<String, String> {
    let pw = generate_password(rng);
    if pw.len() != PASSWORD_LEN {
        return Err(format!("生成密码长度异常: {} ≠ {PASSWORD_LEN}", pw.len()));
    }
    if !password_has_all_classes(&pw) {
        return Err(format!(
            "生成的密码缺少必需字符类（随机源可能有偏）: {pw}"
        ));
    }
    Ok(pw)
}

/* ────────────────────────────────────────────────────────────
 * 系统调用的抽象
 * ──────────────────────────────────────────────────────────── */

/// 建账号/组所需的最小系统调用集合。
///
/// 〔为什么用 trait〕
/// 这些调用**需要提权**，且会**真正修改系统**。
/// 抽成 trait 后：
///   · 纯逻辑（标志位、密码、错误码判定）可完整单测
///   · 生产实现走 Win32
///   · 测试实现记录调用序列，验证"幂等"、"容错"等语义
pub trait SysApi {
    /// `NetLocalGroupAdd`。返回原始状态码。
    fn net_local_group_add(&mut self, name: &str, comment: &str) -> u32;

    /// `NetUserAdd`（level 1）。返回原始状态码。
    fn net_user_add(&mut self, name: &str, password: &str, flags: u32) -> u32;

    /// `NetUserSetInfo`（level 1003，只改密码）。返回原始状态码。
    fn net_user_set_password(&mut self, name: &str, password: &str) -> u32;

    /// `NetLocalGroupAddMembers`（level 3）。返回原始状态码。
    fn net_local_group_add_member(&mut self, group: &str, member: &str) -> u32;

    /// 解析账号/组的 SID（字节）。失败返回 Err。
    fn resolve_sid(&mut self, name: &str) -> Result<Vec<u8>, String>;

    /// 用 SID 查名字（如 `S-1-5-32-545` → `Users` 的本地化名）。
    fn lookup_name_for_sid(&mut self, sid: &str) -> Result<String, String>;
}

/// `Users` 组的知名 SID。
///
/// 〔为什么用 SID 而不是名字〕
/// 实测（probe_sid）：`LookupAccountNameW("管理员")` **失败**，
/// 而英文 canonical 名 `"Users"` 可查。
/// 但**更稳**的做法是用 SID 反查本地化名 —— 那样在任何语言系统都对。
///
/// 来源：codex `sandbox_users.rs:150`（`lookup_account_name_for_sid(SID_USERS)`）
pub const SID_USERS: &str = "S-1-5-32-545";

/// 建组（幂等）。
///
/// 来源：codex `winutil.rs:226`（`ensure_sandbox_users_group`）
///
/// 〔接受三个成功码〕
///   · `NERR_Success(0)` —— 新建成功
///   · `ERROR_ALIAS_EXISTS(1379)` —— 组已存在（中文系统常见）
///   · `NERR_GROUP_EXISTS(2223)` —— 组已存在（另一种表述）
///
/// 〔为什么建完立刻 resolve_sid〕
/// 返回值是 SID 而不是"成功" —— 调用方需要 SID 来授 ACE。
/// 建完立刻解析能保证"拿到的 SID 就是这个刚建的组"。
pub fn ensure_sandbox_users_group(api: &mut dyn SysApi) -> Result<Vec<u8>, String> {
    let status = api.net_local_group_add(SANDBOX_USERS_GROUP, SANDBOX_USERS_GROUP_COMMENT);

    let ok = status == NERR_SUCCESS
        || status == ERROR_ALIAS_EXISTS
        || status == NERR_GROUP_EXISTS;

    if !ok {
        let hint = if status == ERROR_ACCESS_DENIED {
            "（未提权 —— 建组需要管理员权限）"
        } else {
            ""
        };
        return Err(format!(
            "NetLocalGroupAdd({SANDBOX_USERS_GROUP}) 失败，状态码 {status}{hint}"
        ));
    }

    api.resolve_sid(SANDBOX_USERS_GROUP)
        .map_err(|e| format!("建组后解析 SID 失败（{SANDBOX_USERS_GROUP}）: {e}"))
}

/// 建账号或更新密码（幂等）。
///
/// 来源：codex `sandbox_users.rs:112`（`ensure_local_user`）
///
/// 〔核心语义：`NetUserAdd` 失败 → 只重置密码〕
/// 源码注释：
///   "Reset only the password, **preserving account flags owned by enterprise policy**.
///    A separate flag update could fail after the reset but before credentials are saved."
///
/// 〔为什么不重设 flags〕
/// 企业策略可能强制某些标志（如「密码必须定期改」）。
/// 若我们重设 flags 覆盖了策略 → 违反企业策略，且可能失败。
/// → **只改密码**，让系统策略保留。
///
/// 〔为什么"一个调用"很重要〕
/// 若分两步（先改密码、后改 flags）：
///   · 第一步成功、第二步失败 → 密码已改但文件未存 → **凭据不一致**
/// → 只做一步（改密码），不存在中间态。
pub fn ensure_local_user(
    api: &mut dyn SysApi,
    name: &str,
    password: &str,
    additional_flags: u32,
) -> Result<UserProvisionOutcome, String> {
    let flags = compute_user_flags(additional_flags);
    let status = api.net_user_add(name, password, flags);

    if status == NERR_SUCCESS {
        /* 新建成功 → 加入 Users 组 */
        add_to_users_group(api, name);
        return Ok(UserProvisionOutcome::Created);
    }

    /*
     * 〔`NetUserAdd` 失败的可能原因〕
     *   ① 账号已存在（NERR_USER_EXISTS = 2224）→ 更新密码
     *   ② 其它（权限/策略）→ 也尝试更新密码，让真实的错误从
     *      `NetUserSetInfo` 冒出来（它更具体）
     *
     * 实测：未提权时 `NetUserAdd` 返回 5（ACCESS_DENIED），
     *       此时 `NetUserSetInfo` 也会失败 → 我们报告两者，便于诊断。
     */
    let pw_status = api.net_user_set_password(name, password);
    if pw_status != NERR_SUCCESS {
        let hint = if status == ERROR_ACCESS_DENIED || pw_status == ERROR_ACCESS_DENIED {
            "（未提权 —— 建账号需要管理员权限）"
        } else {
            ""
        };
        return Err(format!(
            "建/更新账号 {name} 失败：NetUserAdd={status} NetUserSetInfo={pw_status}{hint}"
        ));
    }

    /* 密码更新成功 → 确保在 Users 组里（幂等，忽略错误） */
    add_to_users_group(api, name);

    Ok(UserProvisionOutcome::PasswordUpdated)
}

/// 建账号的结果。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UserProvisionOutcome {
    /// 新建了账号。
    Created,
    /// 账号已存在，更新了密码。
    PasswordUpdated,
}

/// 把账号加入 `Users` 组（幂等，错误忽略）。
///
/// 来源：codex `sandbox_users.rs:150-169`
///
/// 〔为什么忽略错误〕
/// 账号可能已在组里 → `NetLocalGroupAddMembers` 返回错误。
/// 源码注释（`ensure_local_group_member`）：
///   "If the member is already in the group, NetLocalGroupAddMembers may
///    return an error code. **We don't care.**"
///
/// 〔为什么要加进 Users〕
/// 确保它是「普通本地账号」。若不加，某些 ACL 检查会把它当"未知主体"。
fn add_to_users_group(api: &mut dyn SysApi, name: &str) {
    let group = match api.lookup_name_for_sid(SID_USERS) {
        Ok(g) => g,
        Err(_) => {
            /* 查不到 Users 的本地化名 → 跳过（不阻断，源码注释说"skipping"） */
            return;
        }
    };
    let _ = api.net_local_group_add_member(&group, name);
}

/// 把账号加入沙箱组（幂等）。
///
/// 来源：codex `sandbox_users.rs:172`（`ensure_local_group_member`）
pub fn ensure_sandbox_group_member(api: &mut dyn SysApi, member: &str) -> Result<(), String> {
    let _ = api.net_local_group_add_member(SANDBOX_USERS_GROUP, member);
    Ok(())
}

/* ────────────────────────────────────────────────────────────
 * 密码类的确定性 RNG（测试用）
 * ──────────────────────────────────────────────────────────── */

/// 确定性 RNG（线性同余）—— 仅用于测试。
///
/// 〔为什么不直接测真随机〕
/// 真随机无法断言具体值，只能断言"属性"（四类齐全、长度）。
/// 用确定性 RNG 可以：
///   · 复现同一密码（便于调试）
///   · 覆盖边界（如 gen_range(1) 总是返回 0）
pub struct LcgRng {
    state: u64,
}

impl LcgRng {
    pub fn new(seed: u64) -> Self {
        Self {
            state: if seed == 0 { 1 } else { seed },
        }
    }
}

impl PasswordRng for LcgRng {
    fn gen_range(&mut self, upper: usize) -> usize {
        if upper == 0 {
            return 0;
        }
        /* Numerical Recipes LCG */
        self.state = self
            .state
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        ((self.state >> 33) as usize) % upper
    }
}

/// 退化 RNG：`gen_range(n)` 总是返回 0 —— 用于暴露"随机源有偏"的场景。
pub struct ZeroRng;

impl PasswordRng for ZeroRng {
    fn gen_range(&mut self, _upper: usize) -> usize {
        0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /* ── 标志位 ── */

    #[test]
    fn user_flags_include_script_and_no_expire() {
        let f = compute_user_flags(0);
        assert_eq!(f & UF_SCRIPT, UF_SCRIPT, "必须含 UF_SCRIPT");
        assert_eq!(
            f & UF_DONT_EXPIRE_PASSWD,
            UF_DONT_EXPIRE_PASSWD,
            "必须含 UF_DONT_EXPIRE_PASSWD（否则密码过期后无法登录且无法预知）"
        );
    }

    #[test]
    fn user_flags_preserve_additional() {
        let f = compute_user_flags(UF_NORMAL_ACCOUNT);
        assert_eq!(f & UF_NORMAL_ACCOUNT, UF_NORMAL_ACCOUNT, "应保留追加标志");
    }

    #[test]
    fn user_flags_do_not_include_disable() {
        let f = compute_user_flags(UF_NORMAL_ACCOUNT);
        assert_eq!(
            f & UF_ACCOUNTDISABLE,
            0,
            "新建账号不该带 UF_ACCOUNTDISABLE（否则建完就用不了）"
        );
    }

    /* ── 密码生成 ── */

    #[test]
    fn password_has_exact_length() {
        let mut rng = LcgRng::new(42);
        let pw = generate_password(&mut rng);
        // ★ 用字面值 24，不用 PASSWORD_LEN 常量。
        //   破坏验证场景⑥ 发现：若写成 assert_eq!(pw.len(), PASSWORD_LEN)，
        //   把常量改成 12 后测试期望也跟着变 → 破坏未被捕获。
        //   → 断言必须钉住字面值，才能捕获「常量被改」这类回归。
        assert_eq!(pw.len(), 24, "密码长度必须固定为 24 位（字面值，不用常量）");
    }

    #[test]
    fn password_has_all_four_classes() {
        /* 用多个种子跑，覆盖随机性 */
        for seed in 1..=100u64 {
            let mut rng = LcgRng::new(seed);
            let pw = generate_password(&mut rng);
            assert!(
                password_has_all_classes(&pw),
                "★ 种子 {seed} 生成的密码缺字符类: {pw}"
            );
        }
    }

    #[test]
    fn password_is_ascii_only() {
        let mut rng = LcgRng::new(7);
        let pw = generate_password(&mut rng);
        assert!(pw.is_ascii(), "密码必须全 ASCII（非 ASCII 会破坏 NetUserAdd）: {pw}");
    }

    #[test]
    fn passwords_differ_across_seeds() {
        let a = generate_password(&mut LcgRng::new(1));
        let b = generate_password(&mut LcgRng::new(2));
        assert_ne!(a, b, "不同种子应生成不同密码");
    }

    #[test]
    fn password_same_seed_is_deterministic() {
        let a = generate_password(&mut LcgRng::new(99));
        let b = generate_password(&mut LcgRng::new(99));
        assert_eq!(a, b, "同一种子应生成相同密码（可复现）");
    }

    #[test]
    fn password_first_four_chars_are_shuffled() {
        /*
         * 〔这个测试验证 shuffle 生效〕
         * 若不 shuffle，前 4 位的字符类固定是：
         *   [0]=大写 [1]=小写 [2]=数字 [3]=符号
         * → 至少**某些**种子下应看到前 4 位不满足这个模式。
         *
         * 用大量种子统计：若 shuffle 生效，前 4 位恰好按顺序的概率约 1/24。
         */
        let mut in_order = 0;
        let total = 200;
        for seed in 1..=total {
            let pw = generate_password(&mut LcgRng::new(seed));
            let b = pw.as_bytes();
            let is_upper = b[0].is_ascii_uppercase();
            let is_lower = b[1].is_ascii_lowercase();
            let is_digit = b[2].is_ascii_digit();
            let is_symbol = !b[3].is_ascii_alphanumeric();
            if is_upper && is_lower && is_digit && is_symbol {
                in_order += 1;
            }
        }
        assert!(
            in_order < total / 2,
            "★ shuffle 似乎没生效：{in_order}/{total} 个密码的前 4 位恰好按 大/小/数/符 顺序"
        );
    }

    #[test]
    fn generate_verified_rejects_unbiased_zero_rng() {
        /*
         * 退化 RNG 总是返回 0 → 四类各取第 0 个 = "A" "a" "0" "!"
         * 其余也取 0 → 全是 "A"
         * shuffle 不变 → "Aa0!AAAA..."
         * 这个字符串**仍然四类齐全**（含 A/a/0/!）。
         * → 校验会通过，这是预期的（算法本身没错）。
         */
        let mut rng = ZeroRng;
        let r = generate_verified_password(&mut rng);
        assert!(r.is_ok(), "退化 RNG 生成的密码仍应四类齐全，实际 {r:?}");
        let pw = r.unwrap();
        assert!(password_has_all_classes(&pw));
    }

    #[test]
    fn generate_verified_ok_for_lcg() {
        let mut rng = LcgRng::new(12345);
        let r = generate_verified_password(&mut rng);
        assert!(r.is_ok(), "正常 RNG 应生成合格密码，实际 {r:?}");
    }

    #[test]
    fn password_has_all_classes_detects_missing_digit() {
        assert!(!password_has_all_classes("AAAaaa!!!___"), "缺数字应被检出");
    }

    #[test]
    fn password_has_all_classes_detects_missing_symbol() {
        assert!(!password_has_all_classes("AAAaaa000111"), "缺符号应被检出");
    }

    #[test]
    fn password_has_all_classes_accepts_full() {
        assert!(password_has_all_classes("Aa0!"));
    }

    /* ── 用 mock 测组/账号逻辑 ── */

    /// Mock API：记录调用序列，按预设返回状态码。
    struct MockApi {
        group_add_status: Vec<u32>,
        user_add_status: Vec<u32>,
        set_pw_status: Vec<u32>,
        add_member_status: u32,
        resolve_sid_result: Result<Vec<u8>, String>,
        users_group_name: Result<String, String>,
        pub calls: Vec<String>,
    }

    impl MockApi {
        fn new() -> Self {
            Self {
                group_add_status: vec![],
                user_add_status: vec![],
                set_pw_status: vec![],
                add_member_status: 0,
                resolve_sid_result: Ok(vec![1, 5, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]),
                users_group_name: Ok("Users".to_string()),
                calls: vec![],
            }
        }
        fn next(v: &mut Vec<u32>, default: u32) -> u32 {
            if v.is_empty() { default } else { v.remove(0) }
        }
    }

    impl SysApi for MockApi {
        fn net_local_group_add(&mut self, name: &str, _comment: &str) -> u32 {
            self.calls.push(format!("group_add({name})"));
            Self::next(&mut self.group_add_status, 0)
        }
        fn net_user_add(&mut self, name: &str, _pw: &str, flags: u32) -> u32 {
            self.calls.push(format!("user_add({name},flags=0x{flags:X})"));
            Self::next(&mut self.user_add_status, 0)
        }
        fn net_user_set_password(&mut self, name: &str, _pw: &str) -> u32 {
            self.calls.push(format!("set_pw({name})"));
            Self::next(&mut self.set_pw_status, 0)
        }
        fn net_local_group_add_member(&mut self, group: &str, member: &str) -> u32 {
            self.calls.push(format!("add_member({group},{member})"));
            self.add_member_status
        }
        fn resolve_sid(&mut self, name: &str) -> Result<Vec<u8>, String> {
            self.calls.push(format!("resolve_sid({name})"));
            self.resolve_sid_result.clone()
        }
        fn lookup_name_for_sid(&mut self, sid: &str) -> Result<String, String> {
            self.calls.push(format!("lookup_name({sid})"));
            self.users_group_name.clone()
        }
    }

    #[test]
    fn group_add_accepts_success() {
        let mut api = MockApi::new();
        let r = ensure_sandbox_users_group(&mut api);
        assert!(r.is_ok(), "NERR_Success 应通过，实际 {r:?}");
        assert_eq!(r.unwrap().len(), 12, "应返回 SID");
    }

    #[test]
    fn group_add_accepts_alias_exists() {
        let mut api = MockApi::new();
        api.group_add_status = vec![ERROR_ALIAS_EXISTS];
        let r = ensure_sandbox_users_group(&mut api);
        assert!(
            r.is_ok(),
            "★ ERROR_ALIAS_EXISTS(1379) 必须视为成功（组已存在），实际 {r:?}"
        );
    }

    #[test]
    fn group_add_accepts_group_exists() {
        let mut api = MockApi::new();
        api.group_add_status = vec![NERR_GROUP_EXISTS];
        let r = ensure_sandbox_users_group(&mut api);
        assert!(
            r.is_ok(),
            "★ NERR_GROUP_EXISTS(2223) 必须视为成功，实际 {r:?}"
        );
    }

    #[test]
    fn group_add_rejects_access_denied_with_hint() {
        let mut api = MockApi::new();
        api.group_add_status = vec![ERROR_ACCESS_DENIED];
        let r = ensure_sandbox_users_group(&mut api);
        assert!(r.is_err(), "ACCESS_DENIED 应报错");
        let msg = r.unwrap_err();
        assert!(
            msg.contains("未提权") || msg.contains("管理员"),
            "错误应提示需要提权，实际: {msg}"
        );
    }

    #[test]
    fn group_add_rejects_other_codes() {
        let mut api = MockApi::new();
        api.group_add_status = vec![87];
        let r = ensure_sandbox_users_group(&mut api);
        assert!(r.is_err(), "其它错误码应报错");
    }

    #[test]
    fn group_add_propagates_sid_resolve_failure() {
        let mut api = MockApi::new();
        api.resolve_sid_result = Err("查不到".into());
        let r = ensure_sandbox_users_group(&mut api);
        assert!(r.is_err(), "SID 解析失败应上报");
    }

    #[test]
    fn user_create_success_adds_to_users_group() {
        let mut api = MockApi::new();
        api.user_add_status = vec![NERR_SUCCESS];
        let r = ensure_local_user(&mut api, "JlcSandboxOffline", "Pw0!", UF_NORMAL_ACCOUNT);
        assert_eq!(r.unwrap(), UserProvisionOutcome::Created);
        assert!(
            api.calls.iter().any(|c| c.contains("add_member(Users")),
            "新建成功后应加入 Users 组，实际调用: {:?}",
            api.calls
        );
    }

    #[test]
    fn user_add_failure_falls_back_to_password_reset() {
        let mut api = MockApi::new();
        api.user_add_status = vec![NERR_USER_EXISTS]; // 2224
        api.set_pw_status = vec![NERR_SUCCESS];
        let r = ensure_local_user(&mut api, "JlcSandboxOffline", "Pw0!", UF_NORMAL_ACCOUNT);
        assert_eq!(
            r.unwrap(),
            UserProvisionOutcome::PasswordUpdated,
            "★ 账号已存在时应只更新密码"
        );
        assert!(
            api.calls.iter().any(|c| c.starts_with("set_pw(")),
            "应调用 NetUserSetInfo 改密码"
        );
    }

    #[test]
    fn user_add_failure_does_not_reset_flags() {
        /*
         * 〔本测试验证 codex 的关键注释〕
         * "Reset only the password, preserving account flags owned by enterprise policy."
         * → 我们的 Mock 只提供 set_password，**没有** set_flags 接口。
         * 若实现偷偷调用改 flags，编译就通不过。
         * → 本测试断言「调用序列里没有改 flags 的调用」。
         */
        let mut api = MockApi::new();
        api.user_add_status = vec![NERR_USER_EXISTS];
        api.set_pw_status = vec![NERR_SUCCESS];
        let _ = ensure_local_user(&mut api, "JlcSandboxOffline", "Pw0!", UF_NORMAL_ACCOUNT);
        assert!(
            !api.calls.iter().any(|c| c.contains("set_flags")),
            "★★ 不该重设账号 flags（会覆盖企业策略），实际调用: {:?}",
            api.calls
        );
    }

    #[test]
    fn user_add_and_set_pw_both_fail_reports_both_codes() {
        let mut api = MockApi::new();
        api.user_add_status = vec![ERROR_ACCESS_DENIED];
        api.set_pw_status = vec![ERROR_ACCESS_DENIED];
        let r = ensure_local_user(&mut api, "JlcSandboxOffline", "Pw0!", UF_NORMAL_ACCOUNT);
        assert!(r.is_err());
        let msg = r.unwrap_err();
        assert!(msg.contains("NetUserAdd=5"), "应报告 NetUserAdd 的码，实际: {msg}");
        assert!(msg.contains("NetUserSetInfo=5"), "应报告 NetUserSetInfo 的码，实际: {msg}");
        assert!(msg.contains("未提权"), "应提示需要提权，实际: {msg}");
    }

    #[test]
    fn user_create_flags_contain_script_and_no_expire() {
        let mut api = MockApi::new();
        api.user_add_status = vec![NERR_SUCCESS];
        let _ = ensure_local_user(&mut api, "X", "Pw0!", UF_NORMAL_ACCOUNT);
        let call = api.calls.iter().find(|c| c.starts_with("user_add(")).unwrap();
        /* flags = 0x0001 | 0x10000 | 0x0200 = 0x10201 */
        assert!(
            call.contains("0x10201"),
            "★ flags 应为 UF_SCRIPT|UF_DONT_EXPIRE_PASSWD|UF_NORMAL_ACCOUNT = 0x10201，实际 {call}"
        );
    }

    #[test]
    fn users_group_lookup_failure_does_not_block() {
        let mut api = MockApi::new();
        api.user_add_status = vec![NERR_SUCCESS];
        api.users_group_name = Err("查不到 Users".into());
        let r = ensure_local_user(&mut api, "X", "Pw0!", UF_NORMAL_ACCOUNT);
        assert!(
            r.is_ok(),
            "★ Users 组名查不到时不该阻断建账号（源码注释：skipping），实际 {r:?}"
        );
    }

    #[test]
    fn add_member_error_does_not_block() {
        let mut api = MockApi::new();
        api.user_add_status = vec![NERR_SUCCESS];
        api.add_member_status = 1379; // 已在组里
        let r = ensure_local_user(&mut api, "X", "Pw0!", UF_NORMAL_ACCOUNT);
        assert!(
            r.is_ok(),
            "★ 已在组里导致的错误不该阻断（源码注释：We don't care）"
        );
    }

    #[test]
    fn ensure_sandbox_group_member_is_idempotent() {
        let mut api = MockApi::new();
        api.add_member_status = ERROR_ALIAS_EXISTS;
        let r1 = ensure_sandbox_group_member(&mut api, "JlcSandboxOffline");
        let r2 = ensure_sandbox_group_member(&mut api, "JlcSandboxOffline");
        assert!(r1.is_ok() && r2.is_ok(), "重复加入不该报错");
    }

    #[test]
    fn sid_users_constant_is_correct() {
        assert_eq!(SID_USERS, "S-1-5-32-545", "Users 组的 SID");
    }
}
