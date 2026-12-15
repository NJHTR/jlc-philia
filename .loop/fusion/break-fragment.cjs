/**
 * 破坏验证：上下文片段（A13 / A14）。
 *
 * 用法：node .loop/fusion/break-fragment.cjs
 */

const fs = require('fs');
const { execSync } = require('child_process');

const FRAG = 'local/src/fragment.ts';
const ASM = 'local/src/assemble.ts';
const ORIG = fs.readFileSync(FRAG, 'utf8');
const ORIG_ASM = fs.readFileSync(ASM, 'utf8');
const ORIG_LEN = Buffer.byteLength(ORIG, 'utf8');
const ORIG_ASM_LEN = Buffer.byteLength(ORIG_ASM, 'utf8');

const Q = String.fromCharCode(39);

const FRAG_BREAKS = [
  {
    name: '1 toSegment 不传 order（A13 核心失效）',
    find: '    /* ★ 自描述顺序：装配器只看它，不看 kind（A13） */\n    order: fragment.order,',
    replace: '    /* 破坏：不传 order */',
    expect: 'order',
  },
  {
    name: '2 指令层 base 与 developer 顺序反了',
    find: `    case 'base':
      return ORDER.identity - 50;
    case 'developer':
      return ORDER.identity - 25;`,
    replace: `    case 'base':
      return ORDER.identity - 25;
    case 'developer':
      return ORDER.identity - 50;`,
    expect: 'base',
  },
  {
    name: '3 instructionFragment 不是 Required',
    find: '    retention: { kind: ' + Q + 'Required' + Q + ' },',
    replace: '    retention: { kind: ' + Q + 'Historical' + Q + ' },',
    expect: 'Required',
  },
  {
    name: '4 instructionFragments 跳过空白层的判断失效',
    find: "    if (text === undefined || text.trim() === '') continue;",
    replace: '    if (text === undefined) continue;',
    expect: '空',
  },
  {
    name: '5 kindOf 全部返回 pointer（不许）',
    find: '  const o = fragment.order;',
    replace: '  const o = 0;',
    expect: 'kind',
  },
  {
    name: '6 optional 的优先级被忽略',
    find: '  return textFragment({ id, order, text, retention: { kind: ' + Q + 'Optional' + Q + ', priority } });',
    replace: '  return textFragment({ id, order, text });',
    expect: 'priority',
  },
  {
    name: '7 ORDER 槽位间距改成 1（失去插入空间）',
    find: '  pointer: 100,',
    replace: '  pointer: 1,',
    expect: '间距',
  },
];

const ASM_BREAKS = [
  {
    name: '8 排序退回只看 kind（A13 失效）',
    find: `  const ao = a.order ?? KIND_ORDER.indexOf(a.kind);
  const bo = b.order ?? KIND_ORDER.indexOf(b.kind);
  return ao - bo;`,
    replace: '  return KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind);',
    expect: 'order',
  },
  {
    name: '9 排序忽略 order 的回落（undefined 当 0）',
    find: '  const ao = a.order ?? KIND_ORDER.indexOf(a.kind);',
    replace: '  const ao = a.order ?? 0;',
    expect: '向后兼容',
  },
];

const HARMLESS = [
  {
    name: '无害1：加注释',
    find: '// ── 片段契约 ──────────────────────────────────────',
    replace: '// ── 片段契约（无害改动：加注释）──────────────────',
  },
  {
    name: '无害2：行尾注释',
    find: '  const o = fragment.order;',
    replace: '  const o = fragment.order; /* 等价 */',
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
  fs.writeFileSync(FRAG, ORIG, 'utf8');
  fs.writeFileSync(ASM, ORIG_ASM, 'utf8');
  if (Buffer.byteLength(fs.readFileSync(FRAG, 'utf8'), 'utf8') !== ORIG_LEN) throw new Error('fragment 还原不符');
  if (Buffer.byteLength(fs.readFileSync(ASM, 'utf8'), 'utf8') !== ORIG_ASM_LEN) throw new Error('assemble 还原不符');
}

console.log('=== 破坏验证：上下文片段 ===\n');

const base = runTests();
console.log('基线: pass=' + base.pass + ' fail=' + base.fail + (base.ok ? '  OK' : '  FAIL'));
if (!base.ok) { console.log('基线不绿，中止。'); process.exit(1); }
console.log('');

let caught = 0, missed = 0, compileErrors = 0;

for (const b of FRAG_BREAKS) {
  if (!ORIG.includes(b.find)) { console.log('ANCHOR-MISSING ' + b.name); continue; }
  fs.writeFileSync(FRAG, ORIG.replace(b.find, b.replace), 'utf8');
  const r = runTests();
  restoreAll();
  if (r.pass === -1 && r.fail === -1) { compileErrors++; console.log('COMPILE-ERROR ' + b.name); }
  else if (r.fail > 0) { caught++; console.log('CAUGHT ' + b.name + ' fail=' + r.fail); }
  else { missed++; console.log('MISSED ' + b.name); }
}

for (const b of ASM_BREAKS) {
  if (!ORIG_ASM.includes(b.find)) { console.log('ANCHOR-MISSING ' + b.name); continue; }
  fs.writeFileSync(ASM, ORIG_ASM.replace(b.find, b.replace), 'utf8');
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
  fs.writeFileSync(FRAG, ORIG.replace(h.find, h.replace), 'utf8');
  const r = runTests();
  restoreAll();
  if (r.ok) console.log('OK ' + h.name);
  else { falsePositives++; console.log('FALSE-POSITIVE ' + h.name + ' fail=' + r.fail); }
}

const final = runTests();
console.log('\n=== 汇总 ===');
console.log('破坏 ' + (FRAG_BREAKS.length + ASM_BREAKS.length) + ' | 抓到 ' + caught + ' | 漏 ' + missed + ' | 编译错 ' + compileErrors);
console.log('无害误报 ' + falsePositives);
console.log('还原后 pass=' + final.pass + ' fail=' + final.fail + (final.ok ? '  OK' : '  FAIL'));

const allGood = missed === 0 && compileErrors === 0 && falsePositives === 0 && final.ok;
console.log('\n' + (allGood ? 'BREAK-TEST OK' : 'BREAK-TEST FAILED'));
process.exit(allGood ? 0 : 1);
