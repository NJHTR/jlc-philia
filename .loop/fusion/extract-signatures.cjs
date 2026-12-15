/**
 * 设计 loop 工具 ①：抽取一个子系统的全部公开签名
 *
 * 用途：阶段一每轮的第 ② 步「拉出全部 pub fn / struct / trait 签名清单」
 *       —— 必须用脚本，不能手抄（手抄会漏，83 个破坏验证脚本踩过这个坑）。
 *
 * 用法：
 *   node .loop/fusion/extract-signatures.cjs <source> <subsystem>
 *   source = codex | dsh | easyCode
 *   subsystem = execpolicy / guardian-context / ...
 *
 * 输出：JSON（供下一步逐条对照用），同时打印摘要。
 */

const fs = require('fs');
const path = require('path');

const ROOT = {
  codex: 'D:/refs/codex/codex-rs',
  dsh: 'D:/refs/dsh/packages',
  easyCode: 'C:/Users/NJHTR/IdeaProjects/easyCode/easycode-rs',
};

function walk(dir, ext, out = [], skip = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return out; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === 'target' || e.name === 'node_modules' || e.name === 'dist' || e.name.startsWith('.')) continue;
      walk(p, ext, out, skip);
    } else if (e.name.endsWith(ext)) {
      out.push(p);
    }
  }
  return out;
}

/* Rust: pub fn / pub struct / pub enum / pub trait / pub const / impl Trait for Type */
function extractRust(file) {
  const src = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  const lines = src.split('\n');
  const items = [];
  const re = /^\s*(pub(?:\([^)]*\))?\s+)?(async\s+)?(fn|struct|enum|trait|const|static|type)\s+([A-Za-z_][A-Za-z0-9_]*)/;
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(re);
    if (!m) continue;
    if (!m[1]) continue;                    // 只要 pub
    items.push({
      kind: m[3],
      isAsync: !!m[2],
      name: m[4],
      line: i + 1,
      file,
    });
  }
  /* impl X for Y */
  const implRe = /^\s*impl(?:<[^>]*>)?\s+([A-Za-z_][A-Za-z0-9_]*)(?:<[^>]*>)?\s+for\s+([A-Za-z_][A-Za-z0-9_]*)/;
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(implRe);
    if (m) items.push({ kind: 'impl', isAsync: false, name: m[1] + ' for ' + m[2], line: i + 1, file });
  }
  return items;
}

/* TS: export function / export async function / export interface / export type / export class / export const */
function extractTs(file) {
  const src = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  const lines = src.split('\n');
  const items = [];
  const re = /^\s*export\s+(?:declare\s+)?(async\s+)?(function|interface|type|class|const|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)/;
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(re);
    if (!m) continue;
    items.push({ kind: m[2], isAsync: !!m[1], name: m[3], line: i + 1, file });
  }
  return items;
}

function main() {
  const [source, subsystem] = process.argv.slice(2);
  if (!source || !subsystem) {
    console.error('用法: node extract-signatures.cjs <codex|dsh|easyCode> <subsystem>');
    process.exit(2);
  }
  const base = ROOT[source];
  if (!base) { console.error('未知 source: ' + source); process.exit(2); }

  const dir = path.join(base, subsystem);
  if (!fs.existsSync(dir)) { console.error('不存在: ' + dir); process.exit(2); }

  const rustFiles = walk(dir, '.rs');
  const tsFiles = walk(dir, '.ts');

  let items = [];
  for (const f of rustFiles) items = items.concat(extractRust(f));
  for (const f of tsFiles) items = items.concat(extractTs(f));

  const rel = (p) => p.replace(base + path.sep, '').replace(/\\/g, '/');

  const out = {
    source,
    subsystem,
    dir,
    files: { rust: rustFiles.length, ts: tsFiles.length },
    counts: {},
    items: items.map((it) => ({ ...it, file: rel(it.file) })),
  };
  for (const it of out.items) out.counts[it.kind] = (out.counts[it.kind] || 0) + 1;

  const outPath = '.loop/fusion/sig-' + source + '-' + subsystem + '.json';
  fs.writeFileSync(outPath, JSON.stringify(out, null, 2), 'utf8');

  console.log('=== ' + source + ' / ' + subsystem + ' ===');
  console.log('文件: ' + rustFiles.length + ' rs + ' + tsFiles.length + ' ts');
  console.log('公开项: ' + out.items.length);
  console.log('分布: ' + JSON.stringify(out.counts));
  console.log('');
  console.log('前 30 条:');
  for (const it of out.items.slice(0, 30)) {
    console.log('  ' + it.kind.padEnd(9) + (it.isAsync ? 'async ' : '') +
      it.name.padEnd(34) + it.file + ':' + it.line);
  }
  console.log('');
  console.log('已写入: ' + outPath);
}

main();
