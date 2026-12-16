/**
 * 破坏验证：第 4 档沙箱（A36）。
 *
 * 用法：node .loop/fusion/break-external-sandbox.cjs
 */

const fs = require('fs');
const { execSync } = require('child_process');

const TARGET = 'local/src/external-sandbox.ts';
const BACKUP = '.loop/fusion/.break-external.backup';

/* 自愈 */
if (fs.existsSync(BACKUP)) {
  const backup = fs.readFileSync(BACKUP, 'utf8');
  const current = fs.readFileSync(TARGET, 'utf8');
  if (backup !== current) {
    fs.writeFileSync(TARGET, backup, 'utf8');
    console.log('（自愈）检测到上次中断的残留破坏，已从备份恢复\n');
  }
}

const ORIG = fs.readFileSync(TARGET, 'utf8');
const ORIG_LEN = Buffer.byteLength(ORIG, 'utf8');
fs.writeFileSync(BACKUP, ORIG, 'utf8');

const Q = String.fromCharCode(39);

const BREAKS = [
  {
    name: '1 external 也算 self 隔离（丢掉第 4 档的本质）',
    find: "  return mode === EXTERNAL_SANDBOX_MODE ? 'external' : 'self';",
    replace: "  return 'self';",
    expect: 'external',
  },
  {
    name: '2 read-only 不包装（安全失效）',
    find: "    case 'read-only':\n      return { shouldConfine: true, reason: 'read-only：我方包装（限制写）', mustStillCheck: true };",
    replace: "    case 'read-only':\n      return { shouldConfine: false, reason: 'read-only：我方包装（限制写）', mustStillCheck: true };",
    expect: 'read-only',
  },
  {
    name: '3 workspace-write 不包装',
    find: "    case 'workspace-write':\n      return { shouldConfine: true, reason: 'workspace-write：我方包装（限可写根）', mustStillCheck: true };",
    replace: "    case 'workspace-write':\n      return { shouldConfine: false, reason: 'workspace-write：我方包装（限可写根）', mustStillCheck: true };",
    expect: 'workspace-write',
  },
  {
    name: '4 ★★ danger-full-access 免除检查',
    find: "    case 'danger-full-access':\n      return { shouldConfine: false, reason: 'danger-full-access：不包装，但仍然审计', mustStillCheck: true };",
    replace: "    case 'danger-full-access':\n      return { shouldConfine: false, reason: 'danger-full-access：不包装，但仍然审计', mustStillCheck: false as unknown as true };",
    expect: 'mustStillCheck',
  },
  {
    name: '5 ★★ external 免除检查（最危险的破坏）',
    find: '      return {\n        shouldConfine: false,\n        reason: ' + Q + 'external：外面已隔离，我方不包装；但仍然检查' + Q + ',\n        mustStillCheck: true,\n      };',
    replace: '      return {\n        shouldConfine: false,\n        reason: ' + Q + 'external：外面已隔离，我方不包装；但仍然检查' + Q + ',\n        mustStillCheck: false as unknown as true,\n      };',
    expect: '仍然检查',
  },
  {
    name: '6 external 被当成「不可用」（closed: true）',
    find: '      closed: false,\n      reason: ' + Q + 'external：不问我方 provider（隔离在外部）；但权限闸门与留痕仍生效' + Q + ',',
    replace: '      closed: true,\n      reason: ' + Q + 'external：不问我方 provider（隔离在外部）；但权限闸门与留痕仍生效' + Q + ',',
    expect: 'closed',
  },
  {
    name: '7 external 也问我方 provider',
    find: "    return {\n      asksProvider: false,\n      closed: false,\n      reason: 'external：不问我方 provider（隔离在外部）；但权限闸门与留痕仍生效',\n    };",
    replace: "    return {\n      asksProvider: true,\n      closed: false,\n      reason: 'external：不问我方 provider（隔离在外部）；但权限闸门与留痕仍生效',\n    };",
    expect: 'provider',
  },
  {
    name: '8 isolationNote 为空也通过',
    find: "  if (policy.isolationNote.trim() === '') {",
    replace: '  if ((false as boolean)) {',
    expect: 'isolationNote',
  },
  {
    name: '9 降级时 external 变成 read-only（过严）',
    find: "  return mode === EXTERNAL_SANDBOX_MODE ? 'danger-full-access' : mode;",
    replace: "  return mode === EXTERNAL_SANDBOX_MODE ? 'read-only' : mode;",
    expect: 'danger-full-access',
  },
  {
    name: '10 ★★★ 没经闸门也不抛错（假装检查过了）',
    find: "  if (!checkedPermission) {\n    throw new Error(\n      `模式 ${mode} 的调用没有经过权限闸门 —— 违反 fail-closed 契约`,\n    );\n  }",
    replace: '  /* 破坏：不检查 */',
    expect: '权限闸门',
  },
  {
    name: '11 ★★ external 缺 isolationNote 时留痕不抛错',
    find: "  if (mode === EXTERNAL_SANDBOX_MODE && (isolationNote === undefined || isolationNote.trim() === '')) {\n    throw new Error('external 模式的留痕缺 isolationNote');\n  }",
    replace: '  /* 破坏：不检查 */',
    expect: 'isolationNote',
  },
  {
    name: '12 留痕里的 mustStillCheck 变成 false',
    find: '    mustStillCheck: true,\n    ...(isolationNote !== undefined ? { isolationNote } : {}),',
    replace: '    mustStillCheck: false as unknown as true,\n    ...(isolationNote !== undefined ? { isolationNote } : {}),',
    expect: 'mustStillCheck',
  },
  {
    name: '13 留痕不记 owner',
    find: '    owner: isolationOwner(mode),',
    replace: "    owner: 'self' as IsolationOwner,",
    expect: 'owner',
  },
];

const HARMLESS = [
  {
    name: '无害1：加注释',
    find: '// ── 扩展的模式 ────────────────────────────────────',
    replace: '// ── 扩展的模式（无害改动：加注释）────────────────',
  },
  {
    name: '无害2：行尾注释',
    find: '  return mode === EXTERNAL_SANDBOX_MODE ? ' + Q + 'external' + Q + ' : ' + Q + 'self' + Q + ';',
    replace: '  return mode === EXTERNAL_SANDBOX_MODE ? ' + Q + 'external' + Q + ' : ' + Q + 'self' + Q + '; /* 等价 */',
  },
];

function parse(out) {
  const pass = /# pass (\d+)/.exec(out);
  const fail = /# fail (\d+)/.exec(out);
  return {
    ok: (fail ? Number(fail[1]) : 1) === 0,
    pass: pass ? Number(pass[1]) : -1,
    fail: fail ? Number(fail[1]) : -1,
    out,
  };
}

function runTests() {
  try {
    return parse(execSync('npm run local:test', {
      cwd: process.cwd(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    }));
  } catch (e) {
    return parse(String(e.stdout || '') + String(e.stderr || ''));
  }
}

function restore() {
  fs.writeFileSync(TARGET, ORIG, 'utf8');
  if (Buffer.byteLength(fs.readFileSync(TARGET, 'utf8'), 'utf8') !== ORIG_LEN) {
    throw new Error('还原后长度不符 —— 中止');
  }
}

console.log('=== 破坏验证：第 4 档沙箱 ===\n');

const base = runTests();
console.log('基线: pass=' + base.pass + ' fail=' + base.fail + (base.ok ? '  OK' : '  FAIL'));
if (!base.ok) { console.log('基线不绿，中止。'); process.exit(1); }
console.log('');

let caught = 0, missed = 0, compileErrors = 0;

for (const b of BREAKS) {
  if (!ORIG.includes(b.find)) { console.log('ANCHOR-MISSING ' + b.name); continue; }
  fs.writeFileSync(TARGET, ORIG.replace(b.find, b.replace), 'utf8');
  const r = runTests();
  restore();
  if (r.pass === -1 && r.fail === -1) { compileErrors++; console.log('COMPILE-ERROR ' + b.name); }
  else if (r.fail > 0) { caught++; console.log('CAUGHT ' + b.name + ' fail=' + r.fail); }
  else { missed++; console.log('MISSED ' + b.name); }
}

console.log('\n=== 无害改动（不该误报）===\n');
let falsePositives = 0;
for (const h of HARMLESS) {
  if (!ORIG.includes(h.find)) { console.log('ANCHOR-MISSING ' + h.name); continue; }
  fs.writeFileSync(TARGET, ORIG.replace(h.find, h.replace), 'utf8');
  const r = runTests();
  restore();
  if (r.ok) console.log('OK ' + h.name);
  else { falsePositives++; console.log('FALSE-POSITIVE ' + h.name + ' fail=' + r.fail); }
}

const final = runTests();
console.log('\n=== 汇总 ===');
console.log('破坏 ' + BREAKS.length + ' | 抓到 ' + caught + ' | 漏 ' + missed + ' | 编译错 ' + compileErrors);
console.log('无害误报 ' + falsePositives);
console.log('还原后 pass=' + final.pass + ' fail=' + final.fail + (final.ok ? '  OK' : '  FAIL'));

const allGood = missed === 0 && compileErrors === 0 && falsePositives === 0 && final.ok;
console.log('\n' + (allGood ? 'BREAK-TEST OK' : 'BREAK-TEST FAILED'));
try { fs.rmSync(BACKUP, { force: true }); } catch { /* 忽略 */ }
process.exit(allGood ? 0 : 1);
