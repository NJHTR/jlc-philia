/**
 * 破坏验证：钩子注册表（A23 / A24）。
 *
 * 证明注入的真实破坏会被测试抓到 —— 而不是「编译不过」。
 * compile_error 不算抓到；必须有无害改动场景证明不误报。
 *
 * 用法：node .loop/fusion/break-hook-registry.cjs
 */

const fs = require('fs');
const { execSync } = require('child_process');

const TARGET = 'local/src/hook-registry.ts';
const ASM = 'local/src/assemble.ts';
const ORIG = fs.readFileSync(TARGET, 'utf8');
const ORIG_ASM = fs.readFileSync(ASM, 'utf8');
const ORIG_LEN = Buffer.byteLength(ORIG, 'utf8');
const ORIG_ASM_LEN = Buffer.byteLength(ORIG_ASM, 'utf8');

const Q = String.fromCharCode(39);

const BREAKS = [
  {
    name: '1 deny 不短路',
    find: '      if (outcome.decision === ' + Q + 'deny' + Q + ') {',
    replace: '      if ((false as boolean) && outcome.decision === ' + Q + 'deny' + Q + ') {',
    expect: 'deny',
  },
  {
    name: '2 抛异常不 fail closed（改成 allow）',
    find: '          decision: ' + Q + 'deny' + Q + ', reason, additionalContextCount: 0, threw: true,',
    replace: '          decision: ' + Q + 'allow' + Q + ', reason, additionalContextCount: 0, threw: true,',
    expect: '抛异常',
  },
  {
    name: '3 matcher 不生效',
    find: '      if (reg.matcher !== undefined && !reg.matcher(full)) {',
    replace: '      if ((false as boolean) && reg.matcher !== undefined && !reg.matcher(full)) {',
    expect: 'matcher',
  },
  {
    name: '4 skipped 不记录（沉默不留痕）',
    find: '        skipped.push(`${reg.id}(matcher)`);',
    replace: '        /* 破坏：不记 skipped */',
    expect: 'skipped',
  },
  {
    name: '5 additionalContexts 被丢弃',
    find: '      if (outcome.additionalContexts !== undefined) {\n        contexts.push(...outcome.additionalContexts);\n      }',
    replace: '      if ((false as boolean) && outcome.additionalContexts !== undefined) {\n        contexts.push(...outcome.additionalContexts);\n      }',
    expect: '上下文',
  },
  {
    name: '6 ask 短路（应继续跑）',
    find: '      if (outcome.decision === ' + Q + 'ask' + Q + ') {\n        pendingAsk = {',
    replace: '      if ((false as boolean) && outcome.decision === ' + Q + 'ask' + Q + ') {\n        pendingAsk = {',
    expect: 'ask',
  },
  {
    name: '7 重复 id 不报错（静默覆盖）',
    find: '    if (list.some((r) => r.id === reg.id)) {',
    replace: '    if ((false as boolean) && list.some((r) => r.id === reg.id)) {',
    expect: '重复',
  },
  {
    name: '8 has() 恒 false',
    find: '    return (this.byEvent.get(event)?.length ?? 0) > 0;',
    replace: '    return false;',
    expect: 'has',
  },
  {
    name: '9 unregister 恒失败',
    find: '    list.splice(i, 1);\n    return true;',
    replace: '    return false;',
    expect: '注销',
  },
  {
    name: '10 toolPhaseToHookEvent 反了',
    find: '  return phase === ' + Q + 'pre' + Q + ' ? ' + Q + 'PreToolUse' + Q + ' : ' + Q + 'PostToolUse' + Q + ';',
    replace: '  return phase === ' + Q + 'pre' + Q + ' ? ' + Q + 'PostToolUse' + Q + ' : ' + Q + 'PreToolUse' + Q + ';',
    expect: '映射',
  },
];

/* assemble.ts 上的破坏 */
const ASM_BREAKS = [
  {
    name: '11 hook-context 挪到 KIND_ORDER 末尾（顺序错）',
    find: "  'hook-context',\n  'recent',",
    replace: "  'recent',",
    expect: 'hook-context',
    addAtEnd: "  'hook-context',",
  },
  {
    name: '12 hookContextsToSegments 恒返回空',
    find: '  return contexts.map((text, i) => ({',
    replace: '  if ((true as boolean)) return [];\n  return contexts.map((text, i) => ({',
    expect: 'hookContextsToSegments',
  },
  {
    name: '13 段优先级改成 Required（不该）',
    find: '    retention: { kind: ' + Q + 'Optional' + Q + ', priority: ' + Q + 'Commentary' + Q + ' } as const,',
    replace: '    retention: { kind: ' + Q + 'Required' + Q + ' } as const,',
    expect: 'Optional',
  },
];

const HARMLESS = [
  {
    name: '无害1：加注释',
    find: '// ── 事件 ──────────────────────────────────────────',
    replace: '// ── 事件（无害改动：只加注释）────────────────────',
  },
  {
    name: '无害2：行尾加注释',
    find: '  return (this.byEvent.get(event)?.length ?? 0) > 0;',
    replace: '  return (this.byEvent.get(event)?.length ?? 0) > 0; /* 等价 */',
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
  fs.writeFileSync(TARGET, ORIG, 'utf8');
  fs.writeFileSync(ASM, ORIG_ASM, 'utf8');
  if (Buffer.byteLength(fs.readFileSync(TARGET, 'utf8'), 'utf8') !== ORIG_LEN) throw new Error('hook-registry 还原不符');
  if (Buffer.byteLength(fs.readFileSync(ASM, 'utf8'), 'utf8') !== ORIG_ASM_LEN) throw new Error('assemble 还原不符');
}

console.log('=== 破坏验证：钩子注册表 ===\n');

const base = runTests();
console.log('基线: pass=' + base.pass + ' fail=' + base.fail + (base.ok ? '  OK' : '  FAIL'));
if (!base.ok) { console.log('基线不绿，中止。'); process.exit(1); }
console.log('');

let caught = 0, missed = 0, compileErrors = 0;

/* 先跑 hook-registry 的破坏 */
for (const b of BREAKS) {
  if (!ORIG.includes(b.find)) { console.log('ANCHOR-MISSING ' + b.name); continue; }
  fs.writeFileSync(TARGET, ORIG.replace(b.find, b.replace), 'utf8');
  const r = runTests();
  restoreAll();
  const saw = b.expect.split('|').some((k) => r.out.includes(k));
  if (r.pass === -1 && r.fail === -1) { compileErrors++; console.log('COMPILE-ERROR ' + b.name); }
  else if (r.fail > 0) { caught++; console.log('CAUGHT ' + b.name + ' fail=' + r.fail + (saw ? '' : ' (no-keyword)')); }
  else { missed++; console.log('MISSED ' + b.name); }
}

/* 再跑 assemble 的破坏 */
for (const b of ASM_BREAKS) {
  if (!ORIG_ASM.includes(b.find)) { console.log('ANCHOR-MISSING ' + b.name); continue; }
  let broken = ORIG_ASM.replace(b.find, b.replace);
  if (b.addAtEnd !== undefined) broken = broken.replace("] as const;", b.addAtEnd + "] as const;");
  fs.writeFileSync(ASM, broken, 'utf8');
  const r = runTests();
  restoreAll();
  const saw = b.expect.split('|').some((k) => r.out.includes(k));
  if (r.pass === -1 && r.fail === -1) { compileErrors++; console.log('COMPILE-ERROR ' + b.name); }
  else if (r.fail > 0) { caught++; console.log('CAUGHT ' + b.name + ' fail=' + r.fail + (saw ? '' : ' (no-keyword)')); }
  else { missed++; console.log('MISSED ' + b.name); }
}

console.log('\n=== 无害改动（不该误报）===\n');
let falsePositives = 0;
for (const h of HARMLESS) {
  if (!ORIG.includes(h.find)) { console.log('ANCHOR-MISSING ' + h.name); continue; }
  fs.writeFileSync(TARGET, ORIG.replace(h.find, h.replace), 'utf8');
  const r = runTests();
  restoreAll();
  if (r.ok) console.log('OK ' + h.name);
  else { falsePositives++; console.log('FALSE-POSITIVE ' + h.name + ' fail=' + r.fail); }
}

const final = runTests();
console.log('\n=== 汇总 ===');
console.log('破坏 ' + (BREAKS.length + ASM_BREAKS.length) + ' | 抓到 ' + caught + ' | 漏 ' + missed + ' | 编译错 ' + compileErrors);
console.log('无害误报 ' + falsePositives);
console.log('还原后 pass=' + final.pass + ' fail=' + final.fail + (final.ok ? '  OK' : '  FAIL'));

const allGood = missed === 0 && compileErrors === 0 && falsePositives === 0 && final.ok;
console.log('\n' + (allGood ? 'BREAK-TEST OK' : 'BREAK-TEST FAILED'));
process.exit(allGood ? 0 : 1);
