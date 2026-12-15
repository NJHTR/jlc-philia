/**
 * 破坏验证：会话协议（A34 / A35）。
 *
 * 用法：node .loop/fusion/break-protocol.cjs
 */

const fs = require('fs');
const { execSync } = require('child_process');

const PROTO = 'local/src/protocol.ts';
const TOOLS = 'local/src/tools.ts';
const ORIG = fs.readFileSync(PROTO, 'utf8');
const ORIG_TOOLS = fs.readFileSync(TOOLS, 'utf8');
const ORIG_LEN = Buffer.byteLength(ORIG, 'utf8');
const ORIG_TOOLS_LEN = Buffer.byteLength(ORIG_TOOLS, 'utf8');

const Q = String.fromCharCode(39);

const BREAKS = [
  {
    name: '1 Begin 不登记（配对失效）',
    find: '    this.open.set(event.toolUseId, event);',
    replace: '    /* 破坏：不登记 */',
    expect: '配对',
  },
  {
    name: '2 End 不删除（永远不闭合）',
    find: '    const had = this.open.delete(event.toolUseId);',
    replace: '    const had = this.open.has(event.toolUseId);',
    expect: 'pending',
  },
  {
    name: '3 孤儿 End 不报违规',
    find: `    return {
      kind: 'orphan-end',
      event,
      detail: \`ToolEnd(\${event.toolUseId}) 没有对应的 ToolBegin\`,
    };`,
    replace: '    return null;',
    expect: '孤儿',
  },
  {
    name: '4 drainUnpaired 不清空',
    find: '    this.open.clear();\n    return out;',
    replace: '    return out;',
    expect: '收尾',
  },
  {
    name: '5 delta 不检查 Begin',
    find: '    if (this.open.has(event.toolUseId)) return null;',
    replace: '    if ((true as boolean)) return null;',
    expect: 'orphan-delta',
  },
  {
    name: '6 emit 不调 onEvent',
    find: `    if (this.onEvent !== undefined) {
      try {
        this.onEvent(event);`,
    replace: `    if ((false as boolean) && this.onEvent !== undefined) {
      try {
        this.onEvent(event);`,
    expect: 'onEvent',
  },
  {
    name: '7 emit 不调 onViolation',
    find: `    if (violation !== null && this.onViolation !== undefined) {`,
    replace: `    if ((false as boolean) && violation !== null && this.onViolation !== undefined) {`,
    expect: 'onViolation',
  },
  {
    name: '8 记录序号不递增',
    find: '      seq: this.seq++,',
    replace: '      seq: 0,',
    expect: 'seq',
  },
  {
    name: '9 receive 也记成 out 方向',
    find: `    this.record(op, 'in');`,
    replace: `    this.record(op, 'out');`,
    expect: '方向',
  },
  {
    name: '10 isPairOpen 恒 false',
    find: '  return PAIRED_BEGIN.has(kind);',
    replace: '  return false;',
    expect: 'isPairOpen',
  },
];

const TOOLS_BREAKS = [
  {
    name: '11 start 不发 ToolBegin（配对断）',
    find: `    pipeline.protocol?.emit({
      kind: 'ToolBegin',
      toolUseId,
      toolName: name,
      agentId,
    });`,
    replace: '    /* 破坏：不发 Begin */',
    expect: 'ToolBegin',
  },
  {
    name: '12 失败路径无视 began（产生孤儿 End）',
    find: '      if (began) {\n        pipeline.protocol?.emit({ kind: \'ToolEnd\', toolUseId, ok: false, code });\n      }',
    replace: '      pipeline.protocol?.emit({ kind: \'ToolEnd\', toolUseId, ok: false, code });',
    expect: 'orphan-end',
  },
  {
    name: '13 成功路径不发 ToolEnd',
    find: `    pipeline.protocol?.emit({
      kind: 'ToolEnd',
      toolUseId,
      ok: true,
      code: null,
    });`,
    replace: '    /* 破坏：不发 End */',
    expect: 'ToolEnd',
  },
  {
    name: '14 start 段不 push trace',
    find: `    pipeline.trace.push('start', toolUseId, name, agentId, 'lifecycle:start');`,
    replace: `    /* 破坏：不 push start */`,
    expect: 'start',
  },
];

const HARMLESS = [
  {
    name: '无害1：加注释',
    find: '// ── SQ：Op（客户端 → Agent）─────────────────────────',
    replace: '// ── SQ：Op（无害改动：加注释）──────────────────────',
  },
  {
    name: '无害2：行尾注释',
    find: '  return PAIRED_BEGIN.has(kind);',
    replace: '  return PAIRED_BEGIN.has(kind); /* 等价 */',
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
  fs.writeFileSync(PROTO, ORIG, 'utf8');
  fs.writeFileSync(TOOLS, ORIG_TOOLS, 'utf8');
  if (Buffer.byteLength(fs.readFileSync(PROTO, 'utf8'), 'utf8') !== ORIG_LEN) throw new Error('protocol 还原不符');
  if (Buffer.byteLength(fs.readFileSync(TOOLS, 'utf8'), 'utf8') !== ORIG_TOOLS_LEN) throw new Error('tools 还原不符');
}

console.log('=== 破坏验证：会话协议 ===\n');

const base = runTests();
console.log('基线: pass=' + base.pass + ' fail=' + base.fail + (base.ok ? '  OK' : '  FAIL'));
if (!base.ok) { console.log('基线不绿，中止。'); process.exit(1); }
console.log('');

let caught = 0, missed = 0, compileErrors = 0;

for (const b of BREAKS) {
  if (!ORIG.includes(b.find)) { console.log('ANCHOR-MISSING ' + b.name); continue; }
  fs.writeFileSync(PROTO, ORIG.replace(b.find, b.replace), 'utf8');
  const r = runTests();
  restoreAll();
  if (r.pass === -1 && r.fail === -1) { compileErrors++; console.log('COMPILE-ERROR ' + b.name); }
  else if (r.fail > 0) { caught++; console.log('CAUGHT ' + b.name + ' fail=' + r.fail); }
  else { missed++; console.log('MISSED ' + b.name); }
}

for (const b of TOOLS_BREAKS) {
  if (!ORIG_TOOLS.includes(b.find)) { console.log('ANCHOR-MISSING ' + b.name); continue; }
  fs.writeFileSync(TOOLS, ORIG_TOOLS.replace(b.find, b.replace), 'utf8');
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
  fs.writeFileSync(PROTO, ORIG.replace(h.find, h.replace), 'utf8');
  const r = runTests();
  restoreAll();
  if (r.ok) console.log('OK ' + h.name);
  else { falsePositives++; console.log('FALSE-POSITIVE ' + h.name + ' fail=' + r.fail); }
}

const final = runTests();
console.log('\n=== 汇总 ===');
console.log('破坏 ' + (BREAKS.length + TOOLS_BREAKS.length) + ' | 抓到 ' + caught + ' | 漏 ' + missed + ' | 编译错 ' + compileErrors);
console.log('无害误报 ' + falsePositives);
console.log('还原后 pass=' + final.pass + ' fail=' + final.fail + (final.ok ? '  OK' : '  FAIL'));

const allGood = missed === 0 && compileErrors === 0 && falsePositives === 0 && final.ok;
console.log('\n' + (allGood ? 'BREAK-TEST OK' : 'BREAK-TEST FAILED'));
process.exit(allGood ? 0 : 1);
