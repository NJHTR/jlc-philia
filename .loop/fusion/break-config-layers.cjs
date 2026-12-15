/**
 * 破坏验证：配置分层（A45–A49）。
 *
 * 用法：node .loop/fusion/break-config-layers.cjs
 */

const fs = require('fs');
const { execSync } = require('child_process');

const TARGET = 'local/src/config-layers.ts';
const ORIG = fs.readFileSync(TARGET, 'utf8');
const ORIG_LEN = Buffer.byteLength(ORIG, 'utf8');

const Q = String.fromCharCode(39);

const BREAKS = [
  {
    name: '1 去掉权力判断（低权力能覆盖高权力）',
    find: `    if (prev !== undefined && RANK[layer.kind] < RANK[prev.kind]) {`,
    replace: `    if (false as boolean && prev !== undefined && RANK[layer.kind] < RANK[prev.kind]) {`,
    expect: '需求',
  },
  {
    name: '2 记录被否决的值（删除 overridden.push）',
    find: `      overridden.push({ path, layer: layer.name, value: v, by: prev.source });`,
    replace: `      /* 破坏：不记录否决 */`,
    expect: '否决',
  },
  {
    name: '3 RANK 把 default 与 preference 相等',
    find: `    const RANK: Record<LayerKind, number> = { default: 0, preference: 1, requirement: 2 };`,
    replace: `    const RANK: Record<LayerKind, number> = { default: 1, preference: 1, requirement: 2 };`,
    expect: 'default',
  },
  {
    name: '4 RANK 把 requirement 降到与 preference 相等',
    find: `    const RANK: Record<LayerKind, number> = { default: 0, preference: 1, requirement: 2 };`,
    replace: `    const RANK: Record<LayerKind, number> = { default: 0, preference: 2, requirement: 2 };`,
    expect: '需求',
  },
  {
    name: '5 嵌套对象不深合并（整体替换）',
    find: `      if (!isPlainObject(existing)) target[key] = {};
      mergeInto(target[key] as Record<string, unknown>, v, path, layer, traced, overridden);`,
    replace: `      target[key] = v;`,
    expect: '深合并',
  },
  {
    name: '6 不记溯源（traced 不写）',
    find: `    target[key] = v;
    traced.set(path, {`,
    replace: `    target[key] = v;
    if (false as boolean) traced.set(path, {`,
    expect: '溯源',
  },
  {
    name: '7 严格校验不报未知字段',
    find: '  if (unknown.length === 0) return;',
    replace: '  if ((true as boolean)) return;',
    expect: '未知字段',
  },
  {
    name: '8 findUnknownFields 恒返回空',
    find: `  const out: UnknownField[] = [];`,
    replace: `  const out: UnknownField[] = [];
  if ((true as boolean)) return out;`,
    expect: '未知字段',
  },
  {
    name: '9 hooks 冲突检测失效',
    find: `      if (prev !== undefined && prev.layer !== layer.name) {`,
    replace: `      if (false as boolean && prev !== undefined && prev.layer !== layer.name) {`,
    expect: '冲突',
  },
  {
    name: '10 hooks 同层内也算冲突（误报）',
    find: `      if (prev !== undefined && prev.layer !== layer.name) {`,
    replace: `      if (prev !== undefined) {`,
    expect: '同层',
  },
  {
    name: '11 tracePath 恒 undefined',
    find: `  return resolved.traced.get(dottedPath);`,
    replace: `  return undefined;`,
    expect: '溯源',
  },
];

const HARMLESS = [
  {
    name: '无害1：加注释',
    find: '// ── 层 ────────────────────────────────────────────',
    replace: '// ── 层（无害改动：加注释）────────────────────────',
  },
  {
    name: '无害2：行尾注释',
    find: `  return resolved.traced.get(dottedPath);`,
    replace: `  return resolved.traced.get(dottedPath); /* 等价 */`,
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

console.log('=== 破坏验证：配置分层 ===\n');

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
