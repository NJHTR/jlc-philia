/**
 * 破坏验证：记忆管道（A28–A33）。
 *
 * 用法：node .loop/fusion/break-memory-pipeline.cjs
 */

const fs = require('fs');
const { execSync } = require('child_process');

const TARGET = 'local/src/memory-pipeline.ts';
const BACKUP = '.loop/fusion/.break-memory.backup';

/* 自愈：上次跑被中断会留下破坏残留 */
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
    name: '1 脱敏只替换第一次出现（漏掉后续同类敏感内容）',
    find: '    out = out.replace(rule.pattern, rule.replacement ?? `[已脱敏:${rule.name}]`);',
    replace: '    out = out.replace(new RegExp(rule.pattern.source, rule.pattern.flags.replace(' + Q + 'g' + Q + ", '')), rule.replacement ?? `[已脱敏:${rule.name}]`);",
    expect: '脱敏',
  },
  {
    name: '2 脱敏不记录命中的规则名',
    find: '    hits.push(rule.name);',
    replace: '    /* 破坏：不记 hits */',
    expect: 'hits',
  },
  {
    name: '3 脱敏不替换（只探测）',
    find: '    out = out.replace(rule.pattern, rule.replacement ?? `[已脱敏:${rule.name}]`);',
    replace: '    /* 破坏：不替换 */',
    expect: '脱敏',
  },
  {
    name: '4 自定义 replacement 被忽略',
    find: '    out = out.replace(rule.pattern, rule.replacement ?? `[已脱敏:${rule.name}]`);',
    replace: '    out = out.replace(rule.pattern, `[已脱敏:${rule.name}]`);',
    expect: 'replacement',
  },
  {
    name: '5 阶段一不脱敏',
    find: '  const redacted = redact(raw, options.rules ?? DEFAULT_REDACTION_RULES);',
    replace: '  const redacted = { text: raw, hits: [] as string[] };',
    expect: '脱敏',
  },
  {
    name: '6 阶段一空文本不跳过（两处检查都去掉）',
    find: "  const raw = item.text.trim();\n  if (raw === '') return undefined;\n\n  const redacted = redact(raw, options.rules ?? DEFAULT_REDACTION_RULES);\n  if (redacted.text.trim() === '') {",
    replace: '  const raw = item.text.trim();\n\n  const redacted = redact(raw, options.rules ?? DEFAULT_REDACTION_RULES);\n  if ((false as boolean)) {',
    expect: '空',
  },
  {
    name: '7 阶段一 provenance.from 丢失',
    find: '      from: item.from,',
    replace: "      from: '',",
    expect: '来源',
  },
  {
    name: '8 阶段一 confidence 默认值错误',
    find: '      confidence: item.confidence ?? 0.5,',
    replace: '      confidence: 0.5,',
    expect: 'confidence',
  },
  {
    name: '9 阶段一 evidence 不带 seq',
    find: '    evidence: item.seq === undefined\n      ? `来自 ${item.from}`\n      : `来自 ${item.from} 的 seq=${item.seq}`,',
    replace: '    evidence: `来自 ${item.from}`,',
    expect: 'seq',
  },
  {
    name: '10 classify 恒返回 EPISODIC',
    find: "  if (/(?:步骤|先.+再|流程|命令是|做法是|run\\b|npm\\b|git\\b)/i.test(text)) {\n    return 'PROCEDURAL';\n  }",
    replace: "  if (false as boolean) {\n    return 'PROCEDURAL';\n  }",
    expect: 'PROCEDURAL',
  },
  {
    name: '11 classify 关系性判断失效',
    find: "  if (/(?:负责|属于|合作|队友|owner|由.+做)/i.test(text)) {\n    return 'RELATION';\n  }",
    replace: "  if (false as boolean) {\n    return 'RELATION';\n  }",
    expect: 'RELATION',
  },
  {
    name: '12 校验放过空文本',
    find: "    if (e.canonicalText.trim() === '') {\n      out.push({ rule: 'empty-text', index, detail: '规范表述为空' });\n    }",
    replace: '    /* 破坏：不查空文本 */',
    expect: '空文本',
  },
  {
    name: '13 校验放过缺来源',
    find: "    if (e.provenance.from.trim() === '') {\n      out.push({ rule: 'missing-provenance', index, detail: '缺来源（from 为空）' });\n    }",
    replace: '    /* 破坏：不查来源 */',
    expect: '来源',
  },
  {
    name: '14 校验放过非法时间',
    find: '    if (Number.isNaN(Date.parse(e.provenance.at))) {',
    replace: '    if ((false as boolean)) {',
    expect: '时间',
  },
  {
    name: '15 校验放过越界置信度',
    find: '    if (!(e.confidence >= 0 && e.confidence <= 1)) {',
    replace: '    if ((false as boolean)) {',
    expect: '置信度',
  },
  {
    name: '16 校验的 index 恒为 0',
    find: '  entries.forEach((e, index) => {',
    replace: '  entries.forEach((e) => {\n    const index = 0;',
    expect: 'index',
  },
  {
    name: '17 锁永远拿得到（不检查 held）',
    find: '    if (this.held) return { ok: false, holder: this.holder ?? ' + Q + '(未知)' + Q + ' };',
    replace: '    if ((false as boolean)) return { ok: false, holder: ' + Q + '(未知)' + Q + ' };',
    expect: '持有',
  },
  {
    name: '18 锁允许非持有者释放',
    find: '    if (!this.held || this.holder !== owner) return false;',
    replace: '    if (!this.held) return false;',
    expect: '持有者',
  },
  {
    name: '19 锁释放时不清理 holder',
    find: '    this.held = false;\n    this.holder = undefined;\n    return true;',
    replace: '    this.held = false;\n    return true;',
    expect: 'current',
  },
  {
    name: '20 runConsolidationCheck 拿不到锁时不报告 holder',
    find: '  if (!acquired.ok) return { skipped: true, holder: acquired.holder };',
    replace: "  if (!acquired.ok) return { skipped: true, holder: '' };",
    expect: 'holder',
  },
  {
    name: '21 ★ runConsolidationCheck 不释放锁（finally 里不调 release）',
    find: '  } finally {\n    /* 无论校验是否抛错都要释放 */\n    lock.release(owner);\n  }',
    replace: '  } finally {\n    /* 破坏：不释放 */\n  }',
    expect: '释放',
  },
];

const HARMLESS = [
  {
    name: '无害1：加注释',
    find: '// ── A31 脱敏 ──────────────────────────────────────',
    replace: '// ── A31 脱敏（无害改动：加注释）──────────────────',
  },
  {
    name: '无害2：行尾注释',
    find: '  return { text: out, hits };',
    replace: '  return { text: out, hits }; /* 等价 */',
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

console.log('=== 破坏验证：记忆管道 ===\n');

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
