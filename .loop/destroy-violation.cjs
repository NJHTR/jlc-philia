#!/usr/bin/env node
/**
 * 破坏验证：违规事件模型 + 落盘（§17 第 10 步）。
 *
 * 遵守教训：每条破坏后立刻还原；破坏必须编译；
 * 不用 `if (false)` / 不存在的字面值。
 */

const { execFileSync } = require('child_process');
const fs = require('fs');

const SRC = 'local/src/violation.ts';
const BAK = '.loop/violation.bak';
const TSC = 'node_modules/typescript/bin/tsc';

function sh(cmd, args) {
  try {
    const out = execFileSync(cmd, args, { encoding: 'utf8', stdio: 'pipe' });
    return { code: 0, out };
  } catch (e) {
    return { code: e.status ?? 1, out: (e.stdout || '') + (e.stderr || '') };
  }
}

function buildAndTest() {
  const c = sh('node', [TSC, '-p', 'local/tsconfig.json']);
  if (c.code !== 0) return { compiled: false, failed: [], err: c.out.slice(0, 300) };
  const t = sh('node', ['--test', 'local/dist/test/violation.test.js']);
  const failed = [];
  for (const line of t.out.split('\n')) {
    const m = /^not ok \d+ - (.+)$/.exec(line.trim());
    if (m) failed.push(m[1]);
  }
  return { compiled: true, failed, err: '' };
}

const breaks = [
  {
    name: '① snippet 不截断（日志可能巨大）',
    from: `  if (text.length <= max) return text;`,
    to: `  return text;
  if (text.length <= max) return text;`,
  },
  {
    name: '② 截断后不加标记（读的人以为就这么多）',
    from: "  return text.slice(0, max) + '…（已截断）';",
    to: '  return text.slice(0, max);',
  },
  {
    name: '③ 序号每次从 1 开始（重启后撞号）',
    from: '    this.nextSeq = countExisting(path) + 1;',
    to: '    this.nextSeq = 1;',
  },
  {
    /*
     * 〔这条破坏需要同时改两处〕
     * ① 往 import 里加 writeFileSync（否则编译失败）
     * ② 把追加写改成"读全量→拼数组→整文件覆盖"
     *    后者正是 NDJSON 要避免的做法：尾部损坏就全废。
     */
    name: '④ NDJSON 改成单个 JSON 数组（尾部损坏即全废）',
    edits: [
      {
        from: "import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';",
        to: "import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';",
      },
      {
        from: `    const line = JSON.stringify({ seq: this.nextSeq, ...entry });
    appendFileSync(this.path, line + '\\n', 'utf8');`,
        to: `    const prev: unknown[] = [];
    if (existsSync(this.path)) {
      try {
        for (const l of readFileSync(this.path, 'utf8').split('\\n')) {
          if (l.trim()) prev.push(JSON.parse(l));
        }
      } catch { /* */ }
    }
    prev.push({ seq: this.nextSeq, ...entry });
    writeFileSync(this.path, JSON.stringify(prev), 'utf8');`,
      },
    ],
  },
  {
    name: '⑤ 不自动创建目录（写失败）',
    from: '    mkdirSync(dirname(path), { recursive: true });',
    to: '    void dirname(path);',
  },
  {
    name: '⑥ 默认路径放在工作区概念下（例如 ./violations.ndjson）',
    from: "  return join(jlcHome, 'violations.ndjson');",
    to: "  return 'violations.ndjson';",
  },
  {
    name: '⑦ 文件名不一致（与设计文档不符）',
    from: "  return join(jlcHome, 'violations.ndjson');",
    to: "  return join(jlcHome, 'violations.log');",
  },
  {
    name: '⑧ summarize 的 top 排序反了（最少的排前面）',
    from: '      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))',
    to: '      .sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]))',
  },
  {
    name: '⑨ summarize 不取 topN（全部返回）',
    from: '      .slice(0, topN)',
    to: '      .slice(0, Number.MAX_SAFE_INTEGER)',
  },
  {
    name: '⑩ 凭证检测永远 false（审计可含凭证明文）',
    from: "  if (/(?:^|\\W)sk-[A-Za-z0-9_-]{16,}/.test(text)) return true;",
    to: '  // 破坏：不检测 sk-',
  },
  {
    name: '⑪ 尾部损坏行让整个读取抛错（NDJSON 优势丢失）',
    from: `      try {
        out.push(JSON.parse(line) as ViolationRecord);
      } catch {
        /* 尾部损坏行跳过 —— 这正是 NDJSON 的好处 */
      }`,
    to: `      out.push(JSON.parse(line) as ViolationRecord);`,
  },
  {
    name: '⑫ fileViolation 不裁剪 snippet',
    from: '    snippet: clipSnippet(input.snippet ?? \'\'),',
    to: '    snippet: input.snippet ?? \'\',',
  },
];

console.log('=== 破坏验证：违规事件模型 ===\n');

fs.copyFileSync(SRC, BAK);
const base = buildAndTest();
if (!base.compiled) {
  console.log('基线编译失败：' + base.err);
  fs.unlinkSync(BAK);
  process.exit(1);
}
console.log(`基线：${base.failed.length} 条失败（期望 0）`);
if (base.failed.length !== 0) {
  for (const f of base.failed) console.log('  ' + f);
  fs.copyFileSync(BAK, SRC);
  fs.unlinkSync(BAK);
  process.exit(1);
}

let allCaught = true;
const summary = [];

for (const b of breaks) {
  const original = fs.readFileSync(BAK, 'utf8');
  console.log(`\n${b.name}`);

  const edits = b.edits || [{ from: b.from, to: b.to }];
  const missing = edits.filter((e) => !original.includes(e.from));
  if (missing.length > 0) {
    console.log('  ✗ 锚点不匹配 —— 先怀疑脚本');
    for (const m of missing) console.log('      缺: ' + m.from.trim().slice(0, 60));
    allCaught = false;
    summary.push({ name: b.name, caught: -1 });
    continue;
  }

  let broken = original;
  for (const e of edits) broken = broken.replace(e.from, e.to);
  if (broken === original) {
    console.log('  ✗ 破坏后文本未变 —— 破坏无效');
    allCaught = false;
    summary.push({ name: b.name, caught: -1 });
    continue;
  }

  let r = { compiled: false, failed: [], err: '' };
  try {
    fs.writeFileSync(SRC, broken, 'utf8');
    r = buildAndTest();
  } finally {
    fs.writeFileSync(SRC, original, 'utf8');
  }

  if (!r.compiled) {
    console.log('  ✗ 破坏后编译失败 —— 破坏无效');
    console.log('      ' + r.err.split('\n')[0]);
    allCaught = false;
    summary.push({ name: b.name, caught: -1 });
  } else if (r.failed.length === 0) {
    console.log('  ✗ 测试仍全过 —— 没抓到回归');
    allCaught = false;
    summary.push({ name: b.name, caught: 0 });
  } else {
    console.log(`  ✓ 抓到 ${r.failed.length} 条：`);
    for (const f of r.failed.slice(0, 3)) console.log('      ' + f);
    if (r.failed.length > 3) console.log(`      …还有 ${r.failed.length - 3} 条`);
    summary.push({ name: b.name, caught: r.failed.length });
  }
}

fs.unlinkSync(BAK);
const restored = buildAndTest();
console.log(`\n还原后：编译=${restored.compiled} 失败=${restored.failed.length}（期望 0）`);

console.log('\n================ 汇总 ================');
for (const s of summary) {
  console.log(`${s.caught > 0 ? '✓' : '✗'} ${String(s.caught).padStart(2)} 条  ${s.name}`);
}

const ok = allCaught && restored.compiled && restored.failed.length === 0;
console.log(`\n${ok ? '破坏验证通过（每条都被抓到，且已还原干净）' : '破坏验证未通过'}`);
process.exit(ok ? 0 : 1);
