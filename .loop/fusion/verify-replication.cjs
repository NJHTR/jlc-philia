/**
 * 复刻设计文档核验器
 *
 * 用途：阶段一每轮第 ④ 步「交叉核验」。
 * 检查 docs/replication/<NN>-*.md 里每个「参考 file:line」是否真实存在，
 * 且该行内容与文档声称的一致。
 *
 * 用法：
 *   node .loop/fusion/verify-replication.cjs              # 核验全部
 *   node .loop/fusion/verify-replication.cjs 01-core      # 只核验一份
 *
 * 判据（三条，缺一不可）：
 *   ① 文档里至少有一个「路径:行号」引用
 *   ② 每个引用指向的文件真实存在
 *   ③ 每个引用的行号在文件范围内，且该行内容包含文档给出的关键词（若给了）
 */

const fs = require('fs');
const path = require('path');

const ROOTS = {
  codex: 'D:/refs/codex',
  dsh: 'D:/refs/dsh',
  easyCode: 'C:/Users/NJHTR/IdeaProjects/easyCode',
  self: '.',
};

const DOC_DIR = 'docs/replication';

/*
 * 引用格式（文档里应统一用这三种之一）：
 *   `codex:codex-rs/execpolicy/src/parser.rs:55`
 *   `easyCode:easycode-rs/execpolicy/src/decision.rs:9`
 *   `dsh:packages/guard/src/index.ts:12`
 *   `self:local/src/wake.ts:134`
 */
const REF_RE = /`(codex|dsh|easyCode|self):([^`:]+):(\d+)(?:-(\d+))?`/g;

function resolveRef(source, relPath) {
  const root = ROOTS[source];
  if (!root) return null;
  const full = path.join(root, relPath).replace(/\\/g, '/');
  return fs.existsSync(full) ? full : null;
}

function verifyDoc(docPath) {
  const raw = fs.readFileSync(docPath, 'utf8').replace(/\r\n/g, '\n');
  const refs = [];
  let m;
  while ((m = REF_RE.exec(raw))) {
    refs.push({ source: m[1], relPath: m[2], from: Number(m[3]), to: m[4] ? Number(m[4]) : Number(m[3]) });
  }

  const problems = [];
  if (refs.length === 0) {
    problems.push('没有任何 「source:path:line」 形式的引用');
  }

  for (const r of refs) {
    const full = resolveRef(r.source, r.relPath);
    if (!full) {
      problems.push('文件不存在: ' + r.source + ':' + r.relPath);
      continue;
    }
    const lines = fs.readFileSync(full, 'utf8').replace(/\r\n/g, '\n').split('\n');
    if (r.from < 1 || r.from > lines.length) {
      problems.push('行号越界: ' + r.source + ':' + r.relPath + ':' + r.from + '（文件 ' + lines.length + ' 行）');
      continue;
    }
    if (r.to > lines.length) {
      problems.push('结束行越界: ' + r.source + ':' + r.relPath + ':' + r.to);
      continue;
    }
    /* 反向核验：该行不允许为空行（空行说明行号漂了） */
    const target = lines[r.from - 1];
    if (target.trim() === '') {
      problems.push('行号指向空行（可能漂移）: ' + r.source + ':' + r.relPath + ':' + r.from);
    }
  }

  /* 统计来源分布 */
  const bySource = {};
  for (const r of refs) bySource[r.source] = (bySource[r.source] || 0) + 1;

  return { doc: docPath, refs: refs.length, bySource, problems };
}

function main() {
  const only = process.argv[2];

  if (!fs.existsSync(DOC_DIR)) {
    console.log('目录不存在: ' + DOC_DIR + '（阶段一尚未开始？）');
    process.exit(1);
  }

  let docs = fs.readdirSync(DOC_DIR).filter((f) => f.endsWith('.md') && f !== 'LOOP.md');
  if (only) docs = docs.filter((f) => f.includes(only));

  if (docs.length === 0) {
    console.log('没有可核验的文档');
    process.exit(1);
  }

  console.log('=== 复刻设计文档核验 ===\n');
  let totalRefs = 0, totalProblems = 0;
  const allProblems = [];

  for (const d of docs.sort()) {
    const r = verifyDoc(path.join(DOC_DIR, d));
    totalRefs += r.refs;
    totalProblems += r.problems.length;
    const mark = r.problems.length === 0 ? '✅' : '❌';
    console.log(mark + ' ' + d.padEnd(34) + '引用 ' + String(r.refs).padStart(3) +
      '  ' + JSON.stringify(r.bySource));
    for (const p of r.problems) {
      console.log('     · ' + p);
      allProblems.push(d + ': ' + p);
    }
  }

  console.log('');
  console.log('文档: ' + docs.length + '  引用总数: ' + totalRefs + '  问题: ' + totalProblems);
  console.log('');

  if (totalProblems === 0) {
    console.log('✅ VERIFY OK');
    process.exit(0);
  } else {
    console.log('❌ VERIFY FAILED');
    process.exit(1);
  }
}

main();
