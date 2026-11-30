const fs = require('fs');
const path = require('path');
const os = require('os');

/*
 * 源码级盘点：把 codex 与 DSH 的沙箱模块完整提取成清单。
 *
 * 〔为什么先做这个〕
 * 用户要求"源码级取百家之所长""不要猜测要精确"。
 * 要做精确对齐，必须先把两家的**全部**模块与函数签名列出来 ——
 * 否则只能凭印象挑几个，漏掉关键机制。
 *
 * 〔输出〕
 * .loop/fusion/inventory.json —— 机器可读，供后续对齐脚本用
 */

const OUT_DIR = '.loop/fusion';
const TMP = os.tmpdir();

/** 从 Rust 源码提取 pub fn / pub struct / pub enum 签名 */
function scanRust(src) {
  const items = [];
  const lines = src.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const l = lines[i];
    const m =
      /^(pub )?(pub\(crate\) )?(pub\(super\) )?(unsafe )?(async )?(extern )?(fn|struct|enum|trait|type|const|static)\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(
        l.replace(/^\s+/, ''),
      );
    if (m === null) continue;
    items.push({
      kind: m[7],
      name: m[8],
      isPub: l.trim().startsWith('pub'),
      line: i + 1,
      sig: l.trim().slice(0, 160),
    });
  }
  return items;
}

/** 从 TS 源码提取 export */
function scanTs(src) {
  const items = [];
  const lines = src.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const l = lines[i];
    const m = /^export\s+(declare\s+)?(async\s+)?(function|class|const|let|interface|type|enum)\s+([A-Za-z_$][\w$]*)/.exec(
      l.replace(/^\s+/, ''),
    );
    if (m === null) continue;
    items.push({
      kind: m[3],
      name: m[4],
      isPub: true,
      line: i + 1,
      sig: l.trim().slice(0, 160),
    });
  }
  return items;
}

function collectFiles(root, ext, filter) {
  const out = [];
  (function w(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        if (/node_modules|\.git|target|dist/.test(e.name)) continue;
        w(p);
      } else if (e.name.endsWith(ext)) {
        if (filter === undefined || filter(p)) out.push(p);
      }
    }
  })(root);
  return out;
}

const inventory = { codex: [], dsh: [], generatedAt: new Date().toISOString() };

/* ── codex：windows-sandbox-rs 全部 ── */
{
  const root = path.join(TMP, 'codex-src', 'codex-rs', 'windows-sandbox-rs');
  if (!fs.existsSync(root)) {
    console.log('✗ codex 源码不在:', root);
  } else {
    for (const f of collectFiles(root, '.rs')) {
      const src = fs.readFileSync(f, 'utf8');
      const rel = f.slice(root.length + 1);
      inventory.codex.push({
        file: rel,
        lines: src.split('\n').length,
        isTest: /tests?\b|_tests\.rs|test_/.test(rel),
        items: scanRust(src),
      });
    }
  }
}

/* ── DSH：packages/sandbox 全部 .ts（含 profiles 等） ── */
{
  const root = path.join(TMP, 'dsh-git', 'packages', 'sandbox');
  if (!fs.existsSync(root)) {
    console.log('✗ DSH 源码不在:', root);
  } else {
    for (const f of collectFiles(root, '.ts', (p) => !p.endsWith('.d.ts'))) {
      const src = fs.readFileSync(f, 'utf8');
      const rel = f.slice(root.length + 1);
      inventory.dsh.push({
        file: rel,
        lines: src.split('\n').length,
        isTest: /tests?[\\/]|\.spec\.|\.e2e\./.test(rel),
        items: scanTs(src),
      });
    }
  }
}

fs.mkdirSync(OUT_DIR, { recursive: true });
fs.writeFileSync(path.join(OUT_DIR, 'inventory.json'), JSON.stringify(inventory, null, 2), 'utf8');

const sumRust = inventory.codex.filter((x) => !x.isTest).reduce((a, x) => a + x.lines, 0);
const sumRustT = inventory.codex.filter((x) => x.isTest).reduce((a, x) => a + x.lines, 0);
const sumTs = inventory.dsh.filter((x) => !x.isTest).reduce((a, x) => a + x.lines, 0);
const sumTsT = inventory.dsh.filter((x) => x.isTest).reduce((a, x) => a + x.lines, 0);

console.log('=== 源码盘点 ===\n');
console.log(`codex: ${inventory.codex.length} 文件（非测试 ${inventory.codex.filter((x) => !x.isTest).length}）`);
console.log(`       非测试 ${sumRust} 行 / 测试 ${sumRustT} 行`);
console.log(`DSH  : ${inventory.dsh.length} 文件（非测试 ${inventory.dsh.filter((x) => !x.isTest).length}）`);
console.log(`       非测试 ${sumTs} 行 / 测试 ${sumTsT} 行`);
console.log('');
console.log('清单已写入 .loop/fusion/inventory.json');
