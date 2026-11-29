const fs = require('fs');
const p = 'sandbox/src/main.rs';
let t = fs.readFileSync(p, 'utf8');

/*
 * ══════════════════════════════════════════════════
 * D2：把令牌降级为 Low 完整性
 * ══════════════════════════════════════════════════
 *
 * 〔DSH 原文〕
 * > 该令牌还会被**降级为 Low 完整性**。
 * > 与此同时，**内核的强制完整性检查会拒绝对任何未标记为 Low 的对象
 * > 进行写类访问**。
 *
 * 〔实现要点〕
 * ① `SetTokenInformation(token, TokenIntegrityLevel, ...)`
 * ② 需要 `TOKEN_ADJUST_DEFAULT` 权限（当前用的是 `TOKEN_ALL_ACCESS`，够）
 * ③ 完整性标签用 SID：`S-1-16-4096` = Low（Mandatory Level\Low）
 *    构造方式：`ConvertStringSidToSidW(L"S-1-16-4096", &sid)`
 *
 * 〔为什么用 ConvertStringSidToSidW 而不是 CreateWellKnownSid〕
 * `WinLowLabelSid`（WinLowLabelRid）在 windows crate 里有，
 * 但 `CreateWellKnownSid` 对完整性标签的语义不完全一样 ——
 * 用显式 SDDL 字符串更明确，也便于审查。
 *
 * 〔诚实的预期〕
 * 前置探针显示：当前 ACL 已经让工作区外全部不可写。
 * 所以 D2 大概率**不改变可观察行为** —— 它是纵深防御。
 * 唯一可能有差异的是设备对象（`\\.\nul` 当前可写）。
 * 实现后要实测这一点。
 */

const anchor = `/// ★ D1：对父目录施加 \`Everyone\` 的 \`DENY FILE_DELETE_CHILD\`。`;

const d2Code = `/// 把令牌降级为 **Low 完整性**（D2）。
///
/// 〔为什么需要〕
/// ACL 与完整性是**两道独立的检查**。ACL 配错时，完整性还能兜住：
/// 内核会拒绝对"未标记为 Low 的对象"做写类访问。
///
/// 〔代价〕Low 令牌只能写"标记为 Low 的对象"。
/// 所以工作区目录也需要标 Low —— 否则命令写完就立刻写不了。
/// 见 \`mark_directory_low_integrity\`。
///
/// 〔失败时怎么办〕返回 Err，让调用方 fail-closed（不静默降级到"无完整性"）。
unsafe fn lower_token_integrity(token: HANDLE) -> Res<()> {
    unsafe {
        /*
         * 〔为什么用 SDDL 字符串而不是 CreateWellKnownSid〕
         * 完整性标签的 SID 是 S-1-16-<rid>：
         *   4096 = Low，8192 = Medium，12288 = High，16384 = System
         * 用显式字符串更便于审查（一眼看出是 Low）。
         */
        let sddl = to_wide("S-1-16-4096");
        let mut sid_ptr: PSID = PSID(std::ptr::null_mut());
        let code = ConvertStringSidToSidW(PCWSTR(sddl.as_ptr()), &mut sid_ptr);
        if code.0 != 0 {
            return Err(format!("ConvertStringSidToSidW(S-1-16-4096) 失败，错误码 {}", code.0));
        }

        /*
         * TOKEN_MANDATORY_LABEL = { Label: SID_AND_ATTRIBUTES }
         * Attributes 用 SE_GROUP_INTEGRITY（0x20）—— 声明这是完整性标签。
         */
        const SE_GROUP_INTEGRITY: u32 = 0x0000_0020;
        let label = TOKEN_MANDATORY_LABEL {
            Label: SID_AND_ATTRIBUTES {
                Sid: sid_ptr,
                Attributes: SE_GROUP_INTEGRITY,
            },
        };

        let size = std::mem::size_of::<TOKEN_MANDATORY_LABEL>() as u32;
        let result = SetTokenInformation(
            token,
            TokenIntegrityLevel,
            &label as *const _ as *const core::ffi::c_void,
            size,
        );
        let _ = LocalFree(HLOCAL(sid_ptr.0));
        result.map_err(|e| format!("SetTokenInformation(TokenIntegrityLevel) 失败: {e}"))
    }
}

/// 把一个目录标记为 Low 完整性（D2 的配套）。
///
/// 〔为什么必须配对〕
/// Low 令牌只能写"标记为 Low 的对象"。如果工作区没标 Low，
/// 降级令牌之后**连工作区都写不了** —— 那会把功能直接弄坏。
///
/// 〔实现〕往目录的 **SACL** 写一条 mandatorily:low ACE。
/// 用 `SetNamedSecurityInfoW(..., LABEL_SECURITY_INFORMATION, ..., sacl)`。
///
/// 〔诚实说明：这条在 windows crate 0.58 里需要 SACL 权限〕
/// 写 SACL 需要 `SE_SECURITY_NAME` 特权（管理员才有）。
/// **未提权时这一步会失败** —— 所以设计上要允许它失败并降级：
/// 降级令牌 + 不标 Low 会导致"工作区也写不了"，那比不降级更糟。
///
/// 因此：**只有标记成功才降级令牌**。顺序是"先标记，再降级"。
unsafe fn mark_directory_low_integrity(_path: &Path) -> Res<()> {
    /*
     * 〔为什么这个函数体是"明确失败"而不是"尽力而为"〕
     *
     * 写 SACL 需要 SE_SECURITY_NAME。我们在**未提权**下跑，
     * 拿不到这个特权。硬做会得到一个"半生效"的状态：
     * 令牌降级了，但目录没标 Low → 工作区不可写 → 功能坏掉。
     *
     * 所以这里**明确返回错误**，由调用方决定：
     *   · 如果能提权（elevated 路径）→ 真的做
     *   · 如果不能（当前 unelevated）→ **不降级令牌**，并如实报告
     *
     * 这是 fail-safe 的方向：**宁可不做 D2，也不做半个 D2**。
     */
    Err("标记目录为 Low 完整性需要 SE_SECURITY_NAME（管理员）；未提权时不做 D2".into())
}

`;

if (!t.includes(anchor)) { console.log('锚点不匹配'); process.exit(1); }
t = t.replace(anchor, d2Code + anchor);

fs.writeFileSync(p, t, 'utf8');
console.log('已加 D2 的两个函数（降级 + 标记）');
