/**
 * 破坏验证：工具执行管线（A18）。
 *
 * 证明注入的真实破坏会被测试抓到 —— 而不是「编译不过」。
 * compile_error 不算抓到；必须有无害改动场景证明不误报。
 *
 * 用法：node .loop/fusion/break-test-tool-pipeline.cjs
 */

const fs = require('fs');
const { execSync } = require('child_process');

const TARGET = 'local/src/tool-pipeline.ts';
const ORIG = fs.readFileSync(TARGET, 'utf8');
const ORIG_LEN = Buffer.byteLength(ORIG, 'utf8');

const Q = String.fromCharCode(39);

const BREAKS = [
  {
    name: '1 deny 不短路（继续跑后面的 hook）',
    find: '        if (outcome.decision === ' + Q + 'deny' + Q + ') {',
    replace: '        if ((false as boolean) && outcome.decision === ' + Q + 'deny' + Q + ') {',
    expect: 'deny',
  },
  {
    name: '2 hook 抛异常当作放行（fail open）',
    find: '          decision: ' + Q + 'deny' + Q + ',\n          reason: `hook 抛异常',
    replace: '          decision: ' + Q + 'allow' + Q + ',\n          reason: `hook 抛异常',
    expect: 'hook 抛异常',
  },
  {
    name: '3 matcher 不生效（所有 hook 都跑）',
    find: '      if (hook.matcher !== undefined && !hook.matcher(input.toolName)) continue;',
    replace: '      if ((false as boolean) && hook.matcher !== undefined) continue;',
    expect: 'matcher',
  },
  {
    name: '4 additionalContexts 被丢弃',
    find: '      if (outcome.additionalContexts !== undefined) {\n        contexts.push(...outcome.additionalContexts);\n      }',
    replace: '      if ((false as boolean) && outcome.additionalContexts !== undefined) {\n        contexts.push(...outcome.additionalContexts);\n      }',
    expect: '上下文',
  },
  {
    name: '5 控制工具守卫恒放行',
    find: '    if (!this.guard.isControl(toolName)) return { kind: ' + Q + 'allow' + Q + ' };\n    return this.guard.check(toolName, args);',
    replace: '    return { kind: ' + Q + 'allow' + Q + ' as const };',
    expect: '控制工具',
  },
  {
    name: '6 调用身份计数器不递增（id 重复）',
    find: '    return makeToolUseId(this.agentId, this.counter++);',
    replace: '    return makeToolUseId(this.agentId, this.counter);',
    expect: 'forCall',
  },
  {
    name: '7 trace 序号不递增',
    find: '      seq: this.seq++,',
    replace: '      seq: 0,',
    expect: 'seq',
  },
  {
    name: '8 executedSink 不调用',
    find: '    if (this.executedSink !== undefined) {',
    replace: '    if ((false as boolean) && this.executedSink !== undefined) {',
    expect: '记录',
  },
  {
    name: '9 metricSink 不调用',
    find: '    if (this.metricSink !== undefined) {',
    replace: '    if ((false as boolean) && this.metricSink !== undefined) {',
    expect: '指标',
  },
  {
    name: '10 traceSink 异常向上抛（应被吞掉）',
    find: '      try {\n        this.sinkFn(entry);\n      } catch {',
    replace: '      this.sinkFn(entry);\n      if ((false as boolean)) {',
    expect: 'traceSink',
  },
];

const HARMLESS = [
  {
    name: '无害1：加纯注释',
    find: '// ── 十段 ──────────────────────────────────────────',
    replace: '// ── 十段（无害改动：只加注释）────────────────────',
  },
  {
    name: '无害2：行尾加注释（等价）',
    find: '    return this.guard.check(toolName, args);',
    replace: '    return this.guard.check(toolName, args); /* 等价 */',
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

console.log('=== 破坏验证：工具执行管线 ===\n');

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

  const saw = b.expect.split('|').some((k) => r.out.includes(k));
  if (r.pass === -1 && r.fail === -1) {
    compileErrors++;
    console.log('COMPILE-ERROR ' + b.name + '（不算抓到）');
  } else if (r.fail > 0) {
    caught++;
    console.log('CAUGHT ' + b.name + ' fail=' + r.fail + (saw ? '' : ' (no-keyword)'));
  } else {
    missed++;
    console.log('MISSED ' + b.name);
  }
}

console.log('\n=== 无害改动（不该误报）===\n');
let falsePositives = 0;
for (const h of HARMLESS) {
  if (!ORIG.includes(h.find)) { console.log('ANCHOR-MISSING ' + h.name); continue; }
  fs.writeFileSync(TARGET, ORIG.replace(h.find, h.replace), 'utf8');
  const r = runTests();
  restore();
  if (r.ok) console.log('OK ' + h.name + '（仍全绿）');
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
