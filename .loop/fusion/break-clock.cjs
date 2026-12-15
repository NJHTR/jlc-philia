/**
 * 破坏验证：时间抽象（A1–A6）。
 *
 * 用法：node .loop/fusion/break-clock.cjs
 */

const fs = require('fs');
const { execSync } = require('child_process');

const CLOCK = 'local/src/clock.ts';
const MSG = 'local/src/message.ts';
const ORIG = fs.readFileSync(CLOCK, 'utf8');
const ORIG_MSG = fs.readFileSync(MSG, 'utf8');
const ORIG_LEN = Buffer.byteLength(ORIG, 'utf8');
const ORIG_MSG_LEN = Buffer.byteLength(ORIG_MSG, 'utf8');

const Q = String.fromCharCode(39);

const BREAKS = [
  {
    name: '1 单调分配器用 min 而不是 max（回拨会倒退）',
    find: '      : Math.max(this.lastAssignedMs, wallClockMs);',
    replace: '      : Math.min(this.lastAssignedMs, wallClockMs);',
    expect: '单调',
  },
  {
    name: '2 单调分配器不更新水位',
    find: '    this.lastAssignedMs = time;\n    return time;',
    replace: '    return time;',
    expect: '水位',
  },
  {
    name: '3 restore 取最小值（不是最大值）',
    find: '      if (floor === undefined || ms > floor) floor = ms;',
    replace: '      if (floor === undefined || ms < floor) floor = ms;',
    expect: 'restore',
  },
  {
    name: '4 restore 不调 observe（水位不生效）',
    find: '    if (floor !== undefined) this.observe(floor);',
    replace: '    if ((false as boolean) && floor !== undefined) this.observe(floor);',
    expect: '水位',
  },
  {
    name: '5 restore 不过滤非有限值',
    find: '      if (!Number.isFinite(ms)) continue;',
    replace: '      if ((false as boolean)) continue;',
    expect: '有限',
  },
  {
    name: '6 external 静默降级成 system（fail open）',
    find: `      if (external === undefined) {
        throw new Error(
          'clock source 是 external，但没有提供外部时钟 —— fail closed（不降级成 system）',
        );
      }
      return external;`,
    replace: '      return external ?? new SystemClock();',
    expect: 'fail closed',
  },
  {
    name: '7 fixed 静默降级（fail open）',
    find: `      if (fixed === undefined) {
        throw new Error(
          'clock source 是 fixed，但没有提供固定时钟 —— fail closed（不降级成 system）',
        );
      }
      return fixed;`,
    replace: '      return fixed ?? new SystemClock();',
    expect: 'fail closed',
  },
  {
    name: '8 reset 不清空',
    find: '  reset(): void {\n    this.lastAssignedMs = undefined;\n  }',
    replace: '  reset(): void {\n    /* 破坏：不清空 */\n  }',
    expect: 'reset',
  },
  {
    name: '9 FixedClock.advance 不推进',
    find: '  advance(ms: number): void {\n    this.current += ms;\n  }',
    replace: '  advance(ms: number): void {\n    /* 破坏：不推进 */\n  }',
    expect: '推进',
  },
  {
    name: '10 SystemClock 返回固定值',
    find: '  now(_agentId?: string): number {\n    return Date.now();\n  }',
    replace: '  now(_agentId?: string): number {\n    return 0;\n  }',
    expect: 'SystemClock',
  },
];

const MSG_BREAKS = [
  {
    name: '11 formatTs 不用单调分配器（直接用墙上时钟）',
    find: `  if (obs !== undefined && clock !== undefined) {
    return new Date(obs.now(clock)).toISOString();
  }`,
    replace: `  if ((false as boolean) && obs !== undefined && clock !== undefined) {
    return new Date(obs.now(clock)).toISOString();
  }`,
    expect: 'ts',
  },
];

const HARMLESS = [
  {
    name: '无害1：加注释',
    find: '// ── 时钟来源 ──────────────────────────────────────',
    replace: '// ── 时钟来源（无害改动：加注释）──────────────────',
  },
  {
    name: '无害2：行尾注释',
    find: '    return Date.now();',
    replace: '    return Date.now(); /* 等价 */',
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

function restoreAll() {
  fs.writeFileSync(CLOCK, ORIG, 'utf8');
  fs.writeFileSync(MSG, ORIG_MSG, 'utf8');
  if (Buffer.byteLength(fs.readFileSync(CLOCK, 'utf8'), 'utf8') !== ORIG_LEN) throw new Error('clock 还原不符');
  if (Buffer.byteLength(fs.readFileSync(MSG, 'utf8'), 'utf8') !== ORIG_MSG_LEN) throw new Error('message 还原不符');
}

console.log('=== 破坏验证：时间抽象 ===\n');

const base = runTests();
console.log('基线: pass=' + base.pass + ' fail=' + base.fail + (base.ok ? '  OK' : '  FAIL'));
if (!base.ok) { console.log('基线不绿，中止。'); process.exit(1); }
console.log('');

let caught = 0, missed = 0, compileErrors = 0;

for (const b of BREAKS) {
  if (!ORIG.includes(b.find)) { console.log('ANCHOR-MISSING ' + b.name); continue; }
  fs.writeFileSync(CLOCK, ORIG.replace(b.find, b.replace), 'utf8');
  const r = runTests();
  restoreAll();
  if (r.pass === -1 && r.fail === -1) { compileErrors++; console.log('COMPILE-ERROR ' + b.name); }
  else if (r.fail > 0) { caught++; console.log('CAUGHT ' + b.name + ' fail=' + r.fail); }
  else { missed++; console.log('MISSED ' + b.name); }
}

for (const b of MSG_BREAKS) {
  if (!ORIG_MSG.includes(b.find)) { console.log('ANCHOR-MISSING ' + b.name); continue; }
  fs.writeFileSync(MSG, ORIG_MSG.replace(b.find, b.replace), 'utf8');
  const r = runTests();
  restoreAll();
  if (r.pass === -1 && r.fail === -1) { compileErrors++; console.log('COMPILE-ERROR ' + b.name); }
  else if (r.fail > 0) { caught++; console.log('CAUGHT ' + b.name + ' fail=' + r.fail); }
  else { missed++; console.log('MISSED ' + b.name); }
}

console.log('\n=== 无害改动（不该误报）===\n');
let falsePositives = 0;
for (const h of HARMLESS) {
  if (!ORIG.includes(h.find)) { console.log('ANCHOR-MISSING ' + h.name); continue; }
  fs.writeFileSync(CLOCK, ORIG.replace(h.find, h.replace), 'utf8');
  const r = runTests();
  restoreAll();
  if (r.ok) console.log('OK ' + h.name);
  else { falsePositives++; console.log('FALSE-POSITIVE ' + h.name + ' fail=' + r.fail); }
}

const final = runTests();
console.log('\n=== 汇总 ===');
console.log('破坏 ' + (BREAKS.length + MSG_BREAKS.length) + ' | 抓到 ' + caught + ' | 漏 ' + missed + ' | 编译错 ' + compileErrors);
console.log('无害误报 ' + falsePositives);
console.log('还原后 pass=' + final.pass + ' fail=' + final.fail + (final.ok ? '  OK' : '  FAIL'));

const allGood = missed === 0 && compileErrors === 0 && falsePositives === 0 && final.ok;
console.log('\n' + (allGood ? 'BREAK-TEST OK' : 'BREAK-TEST FAILED'));
process.exit(allGood ? 0 : 1);
