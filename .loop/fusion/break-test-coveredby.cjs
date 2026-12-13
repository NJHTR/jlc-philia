const fs = require('fs');
const path = require('path');

/*
 * 破坏验证：证明 coveredBy 的核验逻辑真的能抓到问题。
 *
 * 三个破坏场景：
 *   ① 声明一个不存在的能力项被覆盖，且覆盖者文档里没有它 → 应报错
 *   ② 覆盖理由过短 → 应报错
 *   ③ 覆盖者文档不存在 → 应报错
 */

const STATE = '.loop/fusion/state.json';
/* ★★★★★ 第 98 项：CRLF 归一（多行锚点在 CRLF 源码上匹配不到）。 */
const origRaw = fs.readFileSync(STATE, 'utf8');
const origLen0 = Buffer.byteLength(origRaw, 'utf8');
const origCrlf = (origRaw.match(/\r\n/g) || []).length > (origRaw.match(/(?<!\r)\n/g) || []).length;
const orig = origRaw.replace(/\r\n/g, '\n');

function runVerifier() {
  const { spawnSync } = require('child_process');
  const r = spawnSync('node', ['.loop/verify-fusion-design.cjs'], { encoding: 'utf8' });
  return (r.stdout || '') + (r.stderr || '');
}

function withState(mutate, label) {
  const s = JSON.parse(orig);
  mutate(s);
  fs.writeFileSync(STATE, JSON.stringify(s, null, 2) + '\n', 'utf8');
  const out = runVerifier();
  const caught = out.includes('覆盖关系有问题') || out.includes('不对账') || out.includes('不一致');
  console.log(`[${label}]`);
  console.log('  核验判定不一致:', caught);
  const msgLines = out.split('\n').filter((l) => l.includes('·') || l.includes('⚠'));
  for (const m of msgLines.slice(0, 3)) console.log('  ' + m.trim());
  console.log('');
  fs.writeFileSync(STATE, origRaw, 'utf8');
  return caught;
}

console.log('=== 破坏验证：coveredBy 核验逻辑 ===\n');

/* ① 假覆盖：把一个不存在于覆盖者文档里的 id 声明为被覆盖 */
const r1 = withState((s) => {
  s.capabilities.coveredBy['FAKE1'] = {
    by: 'H2',
    reason: '这是一个足够长的理由用来通过长度检查但是它声称 FAKE1 由 H2 覆盖而 H2.md 里根本没有 FAKE1 这个词',
    evidence: 'fake',
  };
  s.capabilities.designed.push('FAKE1');
}, '① 假覆盖（覆盖者文档里没有该 id）');

/* ② 理由过短 */
const r2 = withState((s) => {
  s.capabilities.coveredBy['S2'] = { by: 'H2', reason: '短', evidence: 'x' };
}, '② 覆盖理由过短');

/* ③ 覆盖者文档不存在 */
const r3 = withState((s) => {
  s.capabilities.coveredBy['W2'] = {
    by: 'NO_SUCH_DOC',
    reason: '这是一个足够长的理由用来通过长度检查但它指向一个不存在的文档 NO_SUCH_DOC',
    evidence: 'x',
  };
}, '③ 覆盖者文档不存在');

console.log('=== 判读 ===');
const all = r1 && r2 && r3;
console.log('三个破坏场景全部被抓到:', all);
if (all) {
  console.log('→ coveredBy 核验逻辑有效：能抓假覆盖、理由不足、覆盖者缺失。');
} else {
  console.log('→ ✗ 有破坏场景没被抓到，核验逻辑有缺口。');
}

/* 确认恢复 */
fs.writeFileSync(STATE, orig, 'utf8');
console.log('\nstate.json 已恢复原状');
const after = runVerifier();
console.log('恢复后核验:', after.includes('一致') ? '一致 ✓' : '仍不一致 ✗');
