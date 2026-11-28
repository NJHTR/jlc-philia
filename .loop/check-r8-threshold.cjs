/**
 * R8 门槛检查（可执行，用中位数而非单次测量）。
 *
 * ══════════════════════════════════════════════════
 * ★ 为什么要改成多次测量取中位数
 * ══════════════════════════════════════════════════
 *
 * 第一版只跑一次，得到 16ms（接近一帧 16.7ms），
 * 再跑一次得到 19ms（超过阈值）——**结论会在"需要/不需要"之间翻转**。
 *
 * 跑 15 次后发现：
 *   最小 8.35ms / 中位数 9.20ms / 最大 17.91ms
 *
 * **第一次测量包含了 JIT 预热**，稳态其实只要 9ms。
 * 如果我只看单次结果，会得出"接近阈值"的错误结论，
 * 甚至可能为此引入虚拟滚动的复杂度。
 *
 * 〔教训〕性能结论不能建立在单次测量上 —— 尤其当结果接近阈值时。
 *
 * 用法：node .loop/check-r8-threshold.cjs
 */

const fs = require('fs');
const path = require('path');
const { parseMarkdown } = require('C:/Users/NJHTR/IdeaProjects/jl/local/dist/src/markdown-parse.js');

const FRAME_MS = 16.7;
const DOM_LIMIT = 5000;
const MESSAGE_LIMIT = 200;
const RUNS = 11;

const f = path.join(process.env.USERPROFILE, '.jlc-demo', 'mirror', 'c1', 'messages.ndjson');
if (!fs.existsSync(f)) {
  console.log('跳过：没有真实会话数据（', f, '）');
  process.exit(0);
}

const recs = fs.readFileSync(f, 'utf8').trim().split('\n').map((l) => {
  try { return JSON.parse(l); } catch { return null; }
}).filter(Boolean);

function domCost(node) {
  switch (node.t) {
    case 'text': return 0;
    case 'list': return 2 + node.items.length;
    case 'table': return 3 + node.head.length + node.rows.length * (node.rows[0]?.length ?? 1);
    case 'codeBlock': return 3;
    default: return 1;
  }
}
function countNodes(nodes) {
  let total = 0;
  for (const n of nodes) {
    total += domCost(n);
    if ('children' in n) total += countNodes(n.children);
    if (n.t === 'list') for (const item of n.items) total += countNodes(item);
    if (n.t === 'table') {
      for (const c of n.head) total += countNodes(c);
      for (const row of n.rows) for (const c of row) total += countNodes(c);
    }
  }
  return total;
}

// 解析耗时：跑多次取中位数
const times = [];
for (let i = 0; i < RUNS; i += 1) {
  const t0 = process.hrtime.bigint();
  for (const r of recs) parseMarkdown(r.text ?? '');
  times.push(Number(process.hrtime.bigint() - t0) / 1e6);
}
times.sort((a, b) => a - b);
const median = times[Math.floor(RUNS / 2)];

// DOM 估算
let dom = 0;
for (const r of recs) dom += countNodes(parseMarkdown(r.text ?? '').nodes);
const totalDom = dom + recs.length * 6;

let failed = 0;
console.log('=== R8 虚拟滚动门槛检查 ===\n');
console.log('消息条数: ' + recs.length + '（关注线 ' + MESSAGE_LIMIT + '，' + MESSAGE_LIMIT * 10 + ' 报警）');
console.log('解析耗时: 最小 ' + times[0].toFixed(1) + 'ms / 中位数 ' + median.toFixed(1) +
            'ms / 最大 ' + times[RUNS - 1].toFixed(1) + 'ms（' + RUNS + ' 次）');
console.log('DOM 估算: ' + totalDom + '\n');

const checks = [
  ['解析中位数 <= 一帧', median <= FRAME_MS, median.toFixed(1) + 'ms vs ' + FRAME_MS + 'ms'],
  ['DOM 估算 < 无感上限', totalDom < DOM_LIMIT, totalDom + ' vs ' + DOM_LIMIT],
  ['消息条数未达报警线', recs.length <= MESSAGE_LIMIT * 10, recs.length + ' vs ' + MESSAGE_LIMIT * 10],
];
for (const [name, ok, detail] of checks) {
  if (!ok) failed += 1;
  console.log((ok ? '✓' : '✗') + ' ' + name.padEnd(24) + detail);
}

console.log('\n结论：' + (failed === 0
  ? '不需要虚拟滚动（与设计 §14 一致）'
  : '超过阈值 —— 重新评估，先试 content-visibility: auto'));

process.exit(failed === 0 ? 0 : 1);
