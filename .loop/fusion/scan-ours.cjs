const fs = require('fs');
const path = require('path');

/*
 * 盘点我方实现的全部函数签名，供逐项对齐。
 */

const OUT = '.loop/fusion/ours.json';

function scanRust(src) {
  const items = [];
  const lines = src.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const l = lines[i].replace(/^\s+/, '');
    const m = /^(pub(?:\(crate\)|\(super\))?\s+)?(unsafe\s+)?(async\s+)?(fn|struct|enum|trait|type|const|static)\s+([A-Za-z_][\w]*)/.exec(l);
    if (m === null) continue;
    items.push({ kind: m[4], name: m[5], isPub: m[1] !== undefined, line: i + 1, sig: l.slice(0, 160) });
  }
  return items;
}

function scanTs(src) {
  const items = [];
  const lines = src.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const l = lines[i].replace(/^\s+/, '');
    const m = /^export\s+(?:declare\s+)?(?:async\s+)?(function|class|const|let|interface|type|enum)\s+([A-Za-z_$][\w$]*)/.exec(l);
    if (m === null) continue;
    items.push({ kind: m[1], name: m[2], isPub: true, line: i + 1, sig: l.slice(0, 160) });
  }
  return items;
}

const out = { rust: [], ts: [] };

/* Rust 生产文件（排除 probe_*） */
const rsDir = 'sandbox/src';
for (const f of fs.readdirSync(rsDir)) {
  if (!f.endsWith('.rs') || f.startsWith('probe_')) continue;
  const src = fs.readFileSync(path.join(rsDir, f), 'utf8');
  out.rust.push({ file: f, lines: src.split('\n').length, items: scanRust(src) });
}
for (const f of fs.readdirSync(path.join(rsDir, 'bin'))) {
  if (!f.endsWith('.rs') || f.startsWith('probe_')) continue;
  const src = fs.readFileSync(path.join(rsDir, 'bin', f), 'utf8');
  out.rust.push({ file: 'bin/' + f, lines: src.split('\n').length, items: scanRust(src) });
}

/* TS 安全模块 */
const SAFETY = /sandbox|perm|fence|quota|env-policy|violation|pre-execute|network|diagnose|doctor|recon|exit-classify|mode/;
const tsDir = 'local/src';
for (const f of fs.readdirSync(tsDir)) {
  if (!f.endsWith('.ts')) continue;
  if (!SAFETY.test(f)) continue;
  const src = fs.readFileSync(path.join(tsDir, f), 'utf8');
  out.ts.push({ file: f, lines: src.split('\n').length, items: scanTs(src) });
}

fs.writeFileSync(OUT, JSON.stringify(out, null, 2), 'utf8');

const rl = out.rust.reduce((a, x) => a + x.lines, 0);
const tl = out.ts.reduce((a, x) => a + x.lines, 0);
const rn = out.rust.reduce((a, x) => a + x.items.filter((i) => i.kind === 'fn' && i.isPub).length, 0);
const tn = out.ts.reduce((a, x) => a + x.items.length, 0);

console.log('=== 我方实现盘点 ===\n');
console.log(`Rust: ${out.rust.length} 文件 / ${rl} 行 / ${rn} 个 pub fn`);
console.log(`TS  : ${out.ts.length} 文件 / ${tl} 行 / ${tn} 个 export`);
console.log('');
console.log('Rust 文件:');
for (const f of out.rust) console.log(`  ${String(f.lines).padStart(5)}  ${f.file}  (${f.items.filter((i) => i.kind === 'fn').length} fn)`);
console.log('');
console.log('TS 文件（按行）:');
for (const f of out.ts.sort((a, b) => b.lines - a.lines)) {
  console.log(`  ${String(f.lines).padStart(5)}  ${f.file}  (${f.items.length} export)`);
}
console.log('\n写入 ' + OUT);
