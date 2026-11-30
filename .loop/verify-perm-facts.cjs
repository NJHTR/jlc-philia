/**
 * 第二轮核验：**独立事实核查**。
 *
 * 第一轮查"文档自己说了什么"，这一轮查"文档说的事实，源码里真的有吗"。
 * 关键区别：不看文档措辞，只看源码/系统。
 *
 * 五组：
 *   A. 规模数字 —— 重新数一遍，与文档比对
 *   B. codex 机制 —— 源码里真有这些符号吗
 *   C. DSH 机制 —— asar 里真有这些说法吗
 *   D. 我们自己的实现 —— 545 行里有什么、缺什么
 *   E. 本机真实现状 —— 账号/组/规则是否还在
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const doc = fs.readFileSync('docs/permission-sandbox-design.md', 'utf8');
let failed = 0;
let total = 0;
function check(name, ok, detail) {
  total += 1;
  if (ok) console.log('✓ ' + name);
  else { failed += 1; console.log('✗ ' + name + (detail ? '  → ' + detail : '')); }
}

const CODEX = 'C:/Users/NJHTR/IdeaProjects/codex/codex-rs';
const EASY = 'C:/Users/NJHTR/IdeaProjects/easyCode/easycode-rs';

/*
 * 〔口径〕必须递归。文档统一用 `src/` 递归口径（含 bin/conpty/elevated/
 * unified_exec/wfp 子目录）。非递归只数顶层会得到 35 文件 11,937 行，
 * 那是另一个口径，不是"更正确的数字"。
 */
function countLines(dir) {
  if (!fs.existsSync(dir)) return null;
  const out = [];
  (function walk(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.name.endsWith('.rs')) out.push(full);
    }
  })(dir);
  /* 〔wc -l 语义〕数 \n 的个数，不加末尾空元素。 与文档口径一致。 */
  let n = 0;
  for (const f of out) n += (fs.readFileSync(f, 'utf8').match(/\n/g) || []).length;
  return { files: out.length, lines: n };
}

// ══════════════════════════════════════════════════
console.log('=== A. 规模数字：重新数一遍 ===');
// ══════════════════════════════════════════════════
const codexWin = countLines(path.join(CODEX, 'windows-sandbox-rs/src'));
const easyWin = countLines(path.join(EASY, 'windows-sandbox-rs/src'));
check('codex windows-sandbox 文件数 = 58', codexWin.files === 58, String(codexWin.files));
check('codex windows-sandbox 行数 = 19,134', codexWin.lines === 19134, String(codexWin.lines));
check('easyCode windows-sandbox 文件数 = 118', easyWin.files === 118, String(easyWin.files));
check('easyCode windows-sandbox 行数 = 30,202', easyWin.lines === 30202, String(easyWin.lines));
check('★ 文档写的 19,134 与实测一致', Math.abs(codexWin.lines - 19134) < 5);
check('★ 文档写的 30,202 与实测一致', Math.abs(easyWin.lines - 30202) < 5);
const jl = fs.readFileSync('sandbox/src/main.rs', 'utf8').split('\n').length;
/*
 * 〔为什么不写死 545〕实现每步都在增长（第 11 步从 545 → 710）。
 * 写死数字会让每条实现步骤都要改断言。
 * 改成"至少 545 行"（不倒退）+ 报告实际值。
 */
check('jl 沙箱实现不少于 545 行（不倒退）', jl >= 545, String(jl));

// ══════════════════════════════════════════════════
console.log('\n=== B. codex 机制：源码里真有这些符号吗 ===');
// ══════════════════════════════════════════════════
const manager = fs.readFileSync(path.join(CODEX, 'sandboxing/src/manager.rs'), 'utf8');
const denial = fs.readFileSync(path.join(CODEX, 'sandboxing/src/denial.rs'), 'utf8');
const violation = fs.readFileSync(path.join(CODEX, 'sandboxing/src/violation.rs'), 'utf8');
const token = fs.readFileSync(path.join(CODEX, 'windows-sandbox-rs/src/token.rs'), 'utf8');
const setupErr = fs.readFileSync(path.join(CODEX, 'windows-sandbox-rs/src/setup_error.rs'), 'utf8');
const fsSandbox = fs.readFileSync(path.join(CODEX, 'exec-server/src/fs_sandbox.rs'), 'utf8');
const policyTrans = fs.readFileSync(path.join(CODEX, 'sandboxing/src/policy_transforms.rs'), 'utf8');

check('SandboxType 四值', manager.includes('MacosSeatbelt') && manager.includes('LinuxSeccomp')
  && manager.includes('WindowsRestrictedToken'));
check('SandboxablePreference 三值', manager.includes('pub enum SandboxablePreference')
  && manager.includes('Require') && manager.includes('Forbid'));
check('select_initial 存在', manager.includes('fn select_initial'));
check('get_platform_sandbox 存在', manager.includes('fn get_platform_sandbox'));
check('★ 违规 reason 六种都在', ['OperationNotPermitted', 'PermissionDenied', 'ReadOnlyFileSystem',
  'PolicyDenied', 'FailedToWriteFile', 'SignalSyscall'].every((r) => violation.includes(r)));
check('★ NetworkSandboxViolation 字段', violation.includes('pub host: String')
  && violation.includes('pub timestamp: i64'));
check('★ denial 承认不可靠（原文）', denial.includes('fully deterministic way'));
check('★ denial 关键词含 "sandbox"', denial.includes('"sandbox"'));
check('★ glob 只许 deny（原文）', policyTrans.includes('glob file system permissions only support deny-read entries'));
check('★ token.rs 有 WRITE_RESTRICTED', token.includes('WRITE_RESTRICTED'));
check('★ token.rs 有 create_readonly_token_with_cap', token.includes('fn create_readonly_token_with_cap'));
check('★ token.rs 有 capability 版本', token.includes('create_workspace_write_token_with_caps_from'));
// 用 ::{code} => "..." 的形式数，比数枚举行可靠
const errCodeCount = (setupErr.match(/=>\s*"[a-z_]+",/g) || []).length;
check('★ setup_error 错误码 27 种（与文档一致）', errCodeCount === 27, String(errCodeCount));
check('★ setup_error 有 DPAPI 失败码', setupErr.includes('HelperDpapiProtectFailed'));
check('★ setup_error 有隐藏用户？', setupErr.includes('HelperUserCreateOrUpdateFailed'));
// FS_* 常量定义在 client.rs，fs_sandbox.rs 只是引用
const clientRs = fs.readFileSync(path.join(CODEX, 'exec-server/src/client.rs'), 'utf8');
check('★ exec-server 有 FS 方法常量（在 client.rs）',
  clientRs.includes('FS_WRITE_FILE') || clientRs.includes('FS_READ_FILE'));
check('★ exec-server 有 env 白名单', fsSandbox.includes('FS_HELPER_ENV_ALLOWLIST'));
check('★ exec-server 用 SandboxManager', fsSandbox.includes('SandboxManager'));

// 隐藏用户文件
const hideUsers = path.join(CODEX, 'windows-sandbox-rs/src/hide_users.rs');
check('★ hide_users.rs 真的存在', fs.existsSync(hideUsers));

// ══════════════════════════════════════════════════
console.log('\n=== C. easyCode 多出的两样 ===');
// ══════════════════════════════════════════════════
const mxc = countLines(path.join(EASY, 'mxc-sandbox/src'));
check('★ mxc-sandbox 存在', mxc !== null && mxc.lines > 1500, mxc ? String(mxc.lines) : 'null');
const svc = countLines(path.join(EASY, 'windows-sandbox-service/src'));
check('★ windows-sandbox-service = 6,165 行', svc !== null && svc.lines === 6165,
  svc ? String(svc.lines) : 'null');
const mxcLib = fs.readFileSync(path.join(EASY, 'mxc-sandbox/src/lib.rs'), 'utf8');
check('★ MXC 回环限制（原文）', mxcLib.includes('native host-loopback access is bidirectional'));
const svcMachine = fs.existsSync(path.join(EASY, 'windows-sandbox-service/src/machine_policy.rs'));
check('★ machine_policy.rs 存在', svcMachine);

// ══════════════════════════════════════════════════
console.log('\n=== D. 我们自己 545 行：有什么、缺什么 ===');
// ══════════════════════════════════════════════════
const main = fs.readFileSync('sandbox/src/main.rs', 'utf8');
check('有 create_restricted_token', main.includes('fn create_restricted_token'));
check('有 find_logon_sid', main.includes('fn find_logon_sid'));
check('有 workspace_write_sid', main.includes('fn workspace_write_sid'));
check('有 set_ace', main.includes('fn set_ace'));
/*
 * 〔精确判断〕main.rs 里确实有 DELETE_CHILD 常量，
 * 但它只在 FILE_WRITE_MASK（GRANT 给工作区 SID 的掩码）里出现，
 * 即"允许在工作区内删子文件"。
 * D1 要求的是"向 world SID 做 DENY FILE_DELETE_CHILD"，这是完全相反的操作。
 */
const grantsDeleteChild = /FILE_WRITE_MASK[\s\S]{0,200}DELETE_CHILD/.test(main);
const deniesDeleteChildToWorld = /DENY_ACCESS[\s\S]{0,300}DELETE_CHILD/.test(main)
  || /DELETE_CHILD[\s\S]{0,200}DENY_ACCESS/.test(main);
check('★ main.rs 里 DELETE_CHILD 只在 GRANT 掩码中', grantsDeleteChild);
check('★★ D1 已实现：main.rs 里有 world DENY FILE_DELETE_CHILD',
  /deny_delete_child_for_world/.test(main) && /FILE_DELETE_CHILD_ONLY/.test(main));
/*
 * 〔反转〕D2 现在**实现了**（但默认关闭，因为实测会破坏功能 —— 见 §25）。
 * 断言改成"实现存在且默认关闭"。
 */
check('★★ D2 已实现（默认关闭，实测会破坏功能）',
  /lower_token_integrity/.test(main) && /JLC_SB_FORCE_D2/.test(main));
/*
 * 〔反转〕D3 已实现，且**默认生效**（传 temp_dir 即启用）。
 * 与 D2 不同：D3 是功能修复（§26 的探针证明没有它临时目录写不了），
 * 所以不需要"默认关闭"那道保险。
 */
check('★★ D3 已实现且默认生效',
  /temp_write_sid/.test(main) && /temp_dir: Option<PathBuf>/.test(main));
check('★ 缺 WFP', !/Fwpm/.test(main));
/*
 * 〔反转，第 33 步〕Job Object **已实现** —— 但**只为配额**。
 * §8.1.5.1 实测：嵌套下 ACTIVE_PROCESS / PROCESS_MEMORY 有效，
 * 而 KILL_ON_JOB_CLOSE 无效。
 *
 * 所以正确的断言是两段：
 *   ① 有 CreateJobObject        （配额需要）
 *   ② **没有**设 KILL_ON_JOB_CLOSE（生命周期仍靠 PID 树）
 *
 * ② 是关键：加了它就等于给"进程会被自动清理"的假保证。
 */
check('★★ Job Object 已实现（为配额）', /CreateJobObjectW/.test(main));
/*
 * 〔这条断言有个**已知盲点**，如实标注〕
 *
 * 自检结果（用样本测判别力）：
 *   ✓ `flags |= KILL_ON_JOB_CLOSE.0 | ...`  → 能抓到
 *   ✓ `LimitFlags = KILL_ON_JOB_CLOSE`      → 能抓到
 *   ✗ `let k = KILL_ON_JOB_CLOSE.0; flags |= k;` → **抓不到**
 *
 * 经中间变量间接设置会绕过这两条正则。
 * 要完全覆盖需要解析 AST —— 超出核验脚本的合理范围。
 *
 * **如实记在这里，不假装它是铁证。**
 */
check('★★★ 但**没设** KILL_ON_JOB_CLOSE（嵌套下无效，不放假保证）',
  !/KILL_ON_JOB_CLOSE\.0\s*\|/.test(main) &&
  !/LimitFlags[^;]*KILL_ON_JOB_CLOSE/.test(main));
check('★★ 配额确实装配额（SetInformationJobObject 有 ACTIVE_PROCESS）',
  /SetInformationJobObject/.test(main) && /JOB_OBJECT_LIMIT_ACTIVE_PROCESS/.test(main));
check('★★ 生命周期仍靠 PID 树（kill_pid_tree 仍在调用）',
  /kill_pid_tree\(/.test(main));
check('★ 缺常驻授权缓存', !/marker|refresh/i.test(main));
check('★ 缺诊断', !/diagnose/i.test(main));
check('★ 有 125/126 退出码', main.includes('EXIT_SANDBOX_FAILED: u8 = 125')
  && main.includes('EXIT_SANDBOX_DENIED: u8 = 126'));

// ══════════════════════════════════════════════════
console.log('\n=== E. 本机真实现状（codex 留下的东西还在吗）===');
// ══════════════════════════════════════════════════
let accounts = '';
try {
  accounts = execFileSync('powershell', ['-NoProfile', '-Command',
    'Get-LocalUser | Select-Object -ExpandProperty Name'], { encoding: 'utf8' });
} catch { accounts = ''; }
const hasOffline = accounts.includes('CodexSandboxOffline');
const hasOnline = accounts.includes('CodexSandboxOnline');
check('★ 本机仍有 CodexSandboxOffline', hasOffline);
check('★ 本机仍有 CodexSandboxOnline', hasOnline);

let rules = '';
try {
  rules = execFileSync('powershell', ['-NoProfile', '-Command',
    'Get-NetFirewallRule | Where-Object DisplayName -like "*codex_sandbox*" | Select-Object -ExpandProperty DisplayName'],
    { encoding: 'utf8' });
} catch { rules = ''; }
check('★ 本机仍有 codex 沙箱防火墙规则', rules.includes('codex_sandbox'));

const marker = path.join(process.env.USERPROFILE || '', '.codex/.sandbox/setup_marker.json');
check('★ 本机有 setup_marker.json', fs.existsSync(marker));
if (fs.existsSync(marker)) {
  const m = JSON.parse(fs.readFileSync(marker, 'utf8'));
  check('★ marker 里有 offline_username', m.offline_username === 'CodexSandboxOffline');
  check('★ marker 有 version', typeof m.version === 'number');
}
const secrets = path.join(process.env.USERPROFILE || '', '.codex/.sandbox-secrets/sandbox_users.json');
check('★ 本机有 sandbox_users.json', fs.existsSync(secrets));
if (fs.existsSync(secrets)) {
  const s = JSON.parse(fs.readFileSync(secrets, 'utf8'));
  const pw = s.offline && s.offline.password ? String(s.offline.password) : '';
  check('★ 密码是 DPAPI blob（AQAAANC 前缀）', pw.startsWith('AQAAANC'));
}

// ══════════════════════════════════════════════════
console.log('\n=== F. 文档没有编造 claudeCode ===');
// ══════════════════════════════════════════════════
check('★ 明确写"不能确认的"', doc.includes('不能确认的'));
check('★ 提到 255 MB', doc.includes('255 MB'));
check('★ 承认编造过', doc.includes('编造的引用比没有更糟'));
check('★ 没有断言 claudeCode 有 OS 沙箱', !doc.includes('claudeCode 有 OS 级沙箱'));
// 不该出现的伪造引用
/*
 * 〔不能简单查"是否出现"〕文档里出现"终端 ANSI"是为了说明
 * "我曾经编造过这一行"。要查它是否处于**否定语境**。
 */
const ansiIdx = doc.indexOf('终端 ANSI');
const ansiNegated = ansiIdx < 0 || /编造|无依据|错/.test(doc.slice(Math.max(0, ansiIdx - 120), ansiIdx + 60));
check('★ "终端 ANSI" 只出现在承认编造的语境里', ansiNegated);
check('★ 没写 claudeCode 的源码路径', !/claudeCode\/.*\.(rs|ts)/.test(doc));

console.log('\n================');
console.log(failed === 0
  ? '第二轮核验通过（' + total + ' 条断言）'
  : failed + ' / ' + total + ' 条未通过');
process.exit(failed === 0 ? 0 : 1);
