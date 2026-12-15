/**
 * 破坏验证：Agent 状态（A10 / A11）。
 *
 * 用法：node .loop/fusion/break-agent-status.cjs
 */

const fs = require('fs');
const { execSync } = require('child_process');

const TARGET = 'local/src/agent-status.ts';
const ORIG = fs.readFileSync(TARGET, 'utf8');
const ORIG_LEN = Buffer.byteLength(ORIG, 'utf8');

const Q = String.fromCharCode(39);

const BREAKS = [
  {
    name: '1 TurnComplete 带 error 也当 Completed',
    find: `      if (event.error !== undefined) {
        return { kind: 'Errored', message: event.error };
      }`,
    replace: '      /* 破坏：忽略 error */',
    expect: 'Errored',
  },
  {
    name: '2 TurnAborted 当 Completed',
    find: `      return { kind: 'Interrupted', reason: event.reason };`,
    replace: `      return { kind: 'Completed' };`,
    expect: 'Interrupted',
  },
  {
    name: '3 TurnAborted 丢 reason（一律 user）',
    find: `      return { kind: 'Interrupted', reason: event.reason };`,
    replace: `      return { kind: 'Interrupted', reason: 'user' };`,
    expect: 'budget',
  },
  {
    name: '4 Error 事件不派生',
    find: `    case 'Error':
      return { kind: 'Errored', message: event.message };`,
    replace: `    case 'Error':
      return undefined;`,
    expect: 'Errored',
  },
  {
    name: '5 工具事件误派生 Running（不该）',
    find: `    case 'ToolBegin':
    case 'ToolDelta':
    case 'ToolEnd':
    case 'AgentMessage':
    case 'TokenCount':
    case 'ContextCompacted':
      return undefined;`,
    replace: `    case 'ToolBegin':
    case 'ToolDelta':
    case 'ToolEnd':
    case 'AgentMessage':
    case 'TokenCount':
    case 'ContextCompacted':
      return { kind: 'Running' };`,
    expect: 'undefined',
  },
  {
    name: '6 isFinal 把 Interrupted 判成终态',
    find: `    case 'PendingInit':
    case 'Running':
    case 'Interrupted':
      return false;`,
    replace: `    case 'PendingInit':
    case 'Running':
      return false;
    case 'Interrupted':
      return true;`,
    expect: '终态',
  },
  {
    name: '7 isFinal 把 PendingInit 判成终态',
    find: `    case 'PendingInit':
    case 'Running':
    case 'Interrupted':
      return false;`,
    replace: `    case 'Running':
    case 'Interrupted':
      return false;
    case 'PendingInit':
      return true;`,
    expect: '终态',
  },
  {
    name: '8 isResumable 恒 false',
    find: `  return status.kind === ${Q}Interrupted${Q};`,
    replace: '  return false;',
    expect: 'isResumable',
  },
  {
    name: '9 Tracker 不记录历史',
    find: '    this.history.push(transition);',
    replace: '    /* 破坏：不记录 */',
    expect: '历史',
  },
  {
    name: '10 Tracker 不更新当前状态',
    find: '    this.current = next;',
    replace: '    /* 破坏：不更新 */',
    expect: '状态',
  },
  {
    name: '11 Tracker.reset 不清历史',
    find: '    this.current = initial;\n    this.history.length = 0;',
    replace: '    this.current = initial;',
    expect: 'reset',
  },
  {
    name: '12 Tracker.isFinal 恒 false',
    find: '    return isFinal(this.current);',
    replace: '    return false;',
    expect: 'isFinal',
  },
];

const HARMLESS = [
  {
    name: '无害1：加注释',
    find: '// ── 状态 ──────────────────────────────────────────',
    replace: '// ── 状态（无害改动：加注释）──────────────────────',
  },
  {
    name: '无害2：行尾注释',
    find: '    this.current = next;',
    replace: '    this.current = next; /* 等价 */',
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

console.log('=== 破坏验证：Agent 状态 ===\n');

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
process.exit(allGood ? 0 : 1);
