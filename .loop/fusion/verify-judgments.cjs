const fs = require('fs');

/*
 * 核实可疑判定 —— 用户要求"不要猜测要精确"。
 * 差距表里可能有误判，先逐个核实再进设计。
 */

const checks = [
  {
    id: 'I1',
    claim: '专用沙箱账号创建 —— 判定为 ✅',
    why: '正则匹配 NetUserAdd|CreateWellKnownSid，但 CreateWellKnownSid 是**造 SID**，不是**建账号**',
  },
  {
    id: 'I4',
    claim: 'setup marker + 版本校验 —— 判定为 ✅',
    why: '我们只有 installed.json（doctor 用），Rust 侧没有 marker；判定可能过宽',
  },
  {
    id: 'S3',
    claim: 'payload 下发 —— 判定为 ✅',
    why: '正则匹配 payload，但我们的 payload 可能是别的含义',
  },
  {
    id: 'W1',
    claim: 'WFP 引擎 + sublayer + filter —— 判定为 ✅',
    why: '我们只**探测过**（probe_wfp_filter.rs），生产代码里有吗？',
  },
  {
    id: 'W3',
    claim: 'persistent 规则 —— 判定为 ✅',
    why: '同上，可能只在探针里',
  },
  {
    id: 'Y3',
    claim: '策略里带 network 字段 —— 判定为 ✅',
    why: 'TS 有 NetworkPolicy，但 Rust Policy **没有** network 字段（我之前实测确认）',
  },
];

/* 只查生产代码（排除 probe_*） */
const files = [];
for (const f of fs.readdirSync('sandbox/src')) {
  if (f.endsWith('.rs') && !f.startsWith('probe_')) files.push('sandbox/src/' + f);
}
for (const f of fs.readdirSync('sandbox/src/bin')) {
  if (f.endsWith('.rs') && !f.startsWith('probe_')) files.push('sandbox/src/bin/' + f);
}
const rustText = files.map((f) => fs.readFileSync(f, 'utf8')).join('\n');

const tsFiles = fs.readdirSync('local/src').filter((f) => f.endsWith('.ts'));
const tsText = tsFiles.map((f) => fs.readFileSync('local/src/' + f, 'utf8')).join('\n');

function count(text, re) {
  const m = text.match(new RegExp(re, 'g'));
  return m === null ? 0 : m.length;
}

console.log('=== 核实可疑判定 ===\n');

for (const c of checks) {
  console.log(`【${c.id}】 ${c.claim}`);
  console.log(`  疑问: ${c.why}`);
}

console.log('\n=== 关键 API 在生产代码里的真实出现次数 ===\n');

const APIS = [
  ['NetUserAdd（建账号）', /NetUserAdd/g, 'rust'],
  ['NetLocalGroupAdd（建组）', /NetLocalGroupAdd/g, 'rust'],
  ['LogonUser（登录）', /LogonUser/g, 'rust'],
  ['CryptProtectData（DPAPI）', /CryptProtectData/g, 'rust'],
  ['CreateWellKnownSid（造SID）', /CreateWellKnownSid/g, 'rust'],
  ['FwpmFilterAdd0（装过滤器）', /FwpmFilterAdd0/g, 'rust'],
  ['FwpmSubLayerAdd0', /FwpmSubLayerAdd0/g, 'rust'],
  ['FwpmEngineOpen0', /FwpmEngineOpen0/g, 'rust'],
  ['CreateDesktopW（私有桌面）', /CreateDesktopW/g, 'rust'],
  ['SetFileAttributesW（隐藏）', /SetFileAttributesW/g, 'rust'],
];

for (const [name, re, which] of APIS) {
  const t = which === 'rust' ? rustText : tsText;
  const n = count(t, re.source);
  console.log(`  ${name.padEnd(34)} Rust=${n}`);
}

console.log('\n=== Rust Policy 是否真有 network 字段 ===');
const mainRs = fs.readFileSync('sandbox/src/main.rs', 'utf8');
const pi = mainRs.indexOf('struct Policy');
const pj = mainRs.indexOf('\n}', pi);
const policyBody = mainRs.slice(pi, pj);
console.log('  struct Policy 体里含 "network":', /network/.test(policyBody));

console.log('\n=== 结论 ===');
console.log('以上计数来自**生产代码**（已排除 probe_*.rs），');
console.log('若某 API 为 0，则该能力判定为 ✅ 是**误判**，差距表要修正。');
