const fs = require('fs');

/*
 * 修正差距表 —— 用生产代码里的**真实 API 计数**做判据，不用宽泛正则。
 *
 * 〔为什么要改判据〕
 * 第一版用源码文本特征匹配（如 /NetUserAdd|CreateWellKnownSid/），
 * 核实发现 4 处误判 —— 因为 CreateWellKnownSid 是**造 SID**不是**建账号**。
 *
 * 〔新判据〕
 * 每条能力对应**一组关键 Win32/API 调用**，
 * 全部出现在生产代码（排除 probe_*）里才算 ✅。
 * 部分出现算 ◐（半实现）。
 */

const files = [];
for (const f of fs.readdirSync('sandbox/src')) {
  if (f.endsWith('.rs') && !f.startsWith('probe_')) files.push('sandbox/src/' + f);
}
for (const f of fs.readdirSync('sandbox/src/bin')) {
  if (f.endsWith('.rs') && !f.startsWith('probe_')) files.push('sandbox/src/bin/' + f);
}
const rustText = files.map((f) => fs.readFileSync(f, 'utf8')).join('\n');
const tsText = fs
  .readdirSync('local/src')
  .filter((f) => f.endsWith('.ts'))
  .map((f) => fs.readFileSync('local/src/' + f, 'utf8'))
  .join('\n');

const cnt = (t, re) => (t.match(new RegExp(re, 'g')) ?? []).length;
const R = (re) => cnt(rustText, re);
const T = (re) => cnt(tsText, re);

/* 判定：apis 全部 >0 → 'yes'；部分 >0 → 'partial'；全 0 → 'no' */
function judge(apis) {
  const hits = apis.map(([name, re, where]) => ({
    name,
    n: where === 'rust' ? R(re) : T(re),
  }));
  const nonZero = hits.filter((h) => h.n > 0).length;
  const status = nonZero === hits.length ? 'yes' : nonZero === 0 ? 'no' : 'partial';
  return { status, hits };
}

const CAPS = [
  // ── token（已确认全有）──
  { id: 'T1', d: 'token', cap: 'CreateRestrictedToken + DISABLE_MAX_PRIVILEGE', apis: [['CreateRestrictedToken', 'CreateRestrictedToken', 'rust'], ['DISABLE_MAX_PRIVILEGE', 'DISABLE_MAX_PRIVILEGE', 'rust']] },
  { id: 'T2', d: 'token', cap: 'WRITE_RESTRICTED', apis: [['WRITE_RESTRICTED', 'WRITE_RESTRICTED', 'rust']] },
  { id: 'T3', d: 'token', cap: 'restricting SID 列表', apis: [['logonSid', 'logonSid|logon_sid', 'rust'], ['CreateWellKnownSid', 'CreateWellKnownSid', 'rust']] },
  { id: 'T4', d: 'token', cap: 'Low 完整性降级', apis: [['SetTokenInformation', 'SetTokenInformation', 'rust']] },
  { id: 'T5', d: 'token', cap: 'GetTokenInformation 遍历', apis: [['GetTokenInformation', 'GetTokenInformation', 'rust']] },

  // ── acl ──
  { id: 'A1', d: 'acl', cap: '授 ACE', apis: [['SetEntriesInAclW', 'SetEntriesInAclW', 'rust'], ['SetNamedSecurityInfoW', 'SetNamedSecurityInfoW', 'rust']] },
  { id: 'A2', d: 'acl', cap: '撤销 ACE', apis: [['REVOKE_ACCESS', 'REVOKE_ACCESS', 'rust']] },
  { id: 'A3', d: 'acl', cap: 'FILE_DELETE_CHILD deny', apis: [['DELETE_CHILD', 'DELETE_CHILD', 'rust']] },
  { id: 'A4', d: 'acl', cap: 'Low 完整性标签 ACL', apis: [['LABEL_SECURITY_INFORMATION', 'LABEL_SECURITY_INFORMATION', 'rust']] },
  { id: 'A5', d: 'acl', cap: '精确 ACE 比对', apis: [['has_full_access', 'has_full_access_for_user', 'rust'], ['EqualSid', 'EqualSid', 'rust']] },
  { id: 'A6', d: 'acl', cap: '★ 读白名单解析（glob→路径）', apis: [['deny_read 字段', 'deny_read', 'rust']] },
  { id: 'A7', d: 'acl', cap: '★ deny-read ACL 增量状态', apis: [['deny_read_acl_state', 'deny_read_acl_state', 'rust']] },
  { id: 'A8', d: 'acl', cap: '★ grant 生命周期（standing/revocable）', apis: [['AclWriteGrant 之类', 'standing|revocable', 'rust']] },
  { id: 'A9', d: 'acl', cap: '路径级互斥锁', apis: [['path lock', 'withPathLock|path_lock|PathLock', 'rust']] },
  { id: 'A10', d: 'acl', cap: '★ 拒绝 reparse point', apis: [['reparse', 'reparse', 'rust']] },
  { id: 'A11', d: 'acl', cap: '所有者可信校验', apis: [['trusted owner', 'trusted_owner|trustedOwner', 'rust']] },
  { id: 'A12', d: 'acl', cap: '拒绝文件系统根', apis: [['fsRoot 检查', 'filesystem_root|fs_root|is_root', 'rust']] },

  // ── identity ──
  { id: 'I1', d: 'identity', cap: '★ 专用账号创建 + 组', apis: [['NetUserAdd', 'NetUserAdd', 'rust'], ['NetLocalGroupAdd', 'NetLocalGroupAdd', 'rust']] },
  { id: 'I2', d: 'identity', cap: '★ 密码 DPAPI', apis: [['CryptProtectData', 'CryptProtectData', 'rust']] },
  { id: 'I3', d: 'identity', cap: '★ LogonUser', apis: [['LogonUser', 'LogonUser', 'rust']] },
  { id: 'I4', d: 'identity', cap: '★ setup marker 版本校验', apis: [['marker 结构', 'SetupMarker|setup_marker', 'rust']] },
  { id: 'I5', d: 'identity', cap: '★ 隐藏账号', apis: [['SetFileAttributesW', 'SetFileAttributesW', 'rust']] },
  { id: 'I6', d: 'identity', cap: '★ retained logons', apis: [['retained', 'retained_logon', 'rust']] },

  // ── setup ──
  { id: 'S1', d: 'setup', cap: '★ 提权 helper 查找/启动', apis: [['setup exe', 'setup_exe|find_setup', 'rust']] },
  { id: 'S2', d: 'setup', cap: '★ singleflight', apis: [['singleflight', 'singleflight', 'rust']] },
  { id: 'S3', d: 'setup', cap: '★ payload 下发', apis: [['payload', 'payload', 'rust']] },
  { id: 'S4', d: 'setup', cap: '★ helper 失败上报', apis: [['setup_error', 'setup_error|SetupError', 'rust']] },

  // ── helper ──
  { id: 'H1', d: 'helper', cap: '★ helper 物化', apis: [['materialization', 'helper_material|materialization', 'rust']] },
  { id: 'H2', d: 'helper', cap: '★ command-runner 独立进程', apis: [['command_runner', 'command_runner|commandRunner', 'rust']] },
  { id: 'H3', d: 'helper', cap: '★ elevated runner IPC', apis: [['ipc', 'ipc_framed|IpcFrame|runner_client', 'rust']] },

  // ── spawn ──
  { id: 'P1', d: 'spawn', cap: 'CreateProcessAsUserW', apis: [['CreateProcessAsUserW', 'CreateProcessAsUserW', 'rust']] },
  { id: 'P2', d: 'spawn', cap: 'winsta0\\default', apis: [['winsta0', 'winsta0', 'rust']] },
  { id: 'P3', d: 'spawn', cap: '★ 私有桌面/窗口站', apis: [['CreateDesktopW', 'CreateDesktopW', 'rust']] },
  { id: 'P4', d: 'spawn', cap: 'stdio 接管', apis: [['pipe 键', 'StdioPipe|stdio_pipe', 'rust']] },

  // ── job ──
  { id: 'J1', d: 'job', cap: 'Job 配额', apis: [['SetInformationJobObject', 'SetInformationJobObject', 'rust']] },
  { id: 'J2', d: 'job', cap: '嵌套 Job 探测', apis: [['IsProcessInJob', 'IsProcessInJob', 'rust']] },
  { id: 'J3', d: 'job', cap: 'PID 树兜底', apis: [['Toolhelp', 'CreateToolhelp32Snapshot', 'rust']] },

  // ── wfp ──
  { id: 'W1', d: 'wfp', cap: '★ WFP 引擎+sublayer+filter', apis: [['FwpmEngineOpen0', 'FwpmEngineOpen0', 'rust'], ['FwpmSubLayerAdd0', 'FwpmSubLayerAdd0', 'rust'], ['FwpmFilterAdd0', 'FwpmFilterAdd0', 'rust']] },
  { id: 'W2', d: 'wfp', cap: '★ 按 SID 的 BLOCK 滤镜', apis: [['FWP_ACTION_BLOCK', 'FWP_ACTION_BLOCK', 'rust']] },
  { id: 'W3', d: 'wfp', cap: '★ persistent 规则', apis: [['FWPM_SESSION_FLAG', 'FWPM_SESSION_FLAG', 'rust']] },

  // ── policy ──
  { id: 'Y1', d: 'policy', cap: '三模式', apis: [['三模式字面量', 'danger-full-access', 'ts']] },
  { id: 'Y2', d: 'policy', cap: '★ external-sandbox 模式', apis: [['external-sandbox', 'external-sandbox|ExternalSandbox', 'ts']] },
  { id: 'Y3', d: 'policy', cap: '★ Rust 策略带 network', apis: [['Rust Policy network', 'network', 'rust']] },
  { id: 'Y4', d: 'policy', cap: '升权阶梯', apis: [['ESCALATION_LADDER', 'ESCALATION_LADDER', 'ts']] },

  // ── env ──
  { id: 'E1', d: 'env', cap: '环境裁剪', apis: [['buildEnv', 'buildEnv', 'ts']] },

  // ── uninstall ──
  { id: 'U1', d: 'uninstall', cap: '★ 卸载全流程', apis: [['NetUserDel', 'NetUserDel', 'rust']] },
  { id: 'U2', d: 'uninstall', cap: '孤儿检测', apis: [['orphan', 'orphan', 'ts']] },

  // ── fs ──
  { id: 'F1', d: 'fs', cap: 'FileFence', apis: [['FileFence', 'FileFence', 'ts']] },
  { id: 'F2', d: 'fs', cap: '硬链接检测', apis: [['nlink', 'nlink', 'ts']] },
];

const rows = [];
let yes = 0, partial = 0, no = 0;
for (const c of CAPS) {
  const j = judge(c.apis);
  if (j.status === 'yes') yes += 1;
  else if (j.status === 'partial') partial += 1;
  else no += 1;
  rows.push({ id: c.id, domain: c.d, cap: c.cap, status: j.status, hits: j.hits });
}

const pad = (s, n) => String(s).padEnd(n);
const mark = (s) => (s === 'yes' ? '✅' : s === 'partial' ? '◐' : '❌');

console.log('=== 修正后的能力差距表（基于生产代码真实 API 计数）===\n');
console.log(pad('ID', 5) + pad('域', 11) + pad('能力', 44) + pad('状态', 6) + '证据');
console.log('-'.repeat(96));
let cur = '';
for (const r of rows) {
  if (r.domain !== cur) { cur = r.domain; console.log(''); }
  const ev = r.hits.map((h) => `${h.name}=${h.n}`).join(' ');
  console.log(pad(r.id, 5) + pad(r.domain, 11) + pad(r.cap.replace('★ ', ''), 44) + pad(mark(r.status), 6) + ev.slice(0, 30));
}

console.log('\n' + '='.repeat(60));
console.log(`能力项 ${CAPS.length}`);
console.log(`  完整 ✅ ${yes}`);
console.log(`  半实现 ◐ ${partial}`);
console.log(`  缺失 ❌ ${no}`);
const miss = rows.filter((r) => r.status !== 'yes');
console.log(`  待补 ${miss.length}: ${miss.map((r) => r.id).join(', ')}`);

fs.writeFileSync('.loop/fusion/gaps-v2.json', JSON.stringify({ total: CAPS.length, yes, partial, no, rows }, null, 2), 'utf8');
console.log('\n写入 .loop/fusion/gaps-v2.json');
