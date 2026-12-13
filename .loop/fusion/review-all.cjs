const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

/*
 * ★★★★★ 第 98 项：逐个复核 76 个旧破坏验证（用 dev profile）。
 *
 * 〔★★★★★ 为什么必须做〕
 * 第 97 项把 76 个脚本改成 dev profile，但**没重跑** ->
 * 旧结论（用 release 得出、约 1/3 场景可能失效）**仍未确认**。
 * 抽样 3 个通过只能「强烈提示」，不能推断 76 个。
 *
 * 〔★★★ 本脚本〕串行跑每个脚本，抓 verdict 行，汇总。
 * 每个脚本 5-20 分钟 -> 全部跑完可能很久 -> **支持分批**（--from/--count）。
 */

const dir = '.loop/fusion';
const all = fs.readdirSync(dir)
  .filter((f) => f.startsWith('break-test-') && f.endsWith('.cjs'))
  .sort();

/* ★ 支持分批 */
const args = process.argv.slice(2);
let from = 0, count = all.length;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--from') from = Number(args[i + 1]);
  if (args[i] === '--count') count = Number(args[i + 1]);
}
const batch = all.slice(from, from + count);

console.log(`=== 复核 ${batch.length} 个（第 ${from + 1}..${from + batch.length} / 共 ${all.length}）===\n`);

const results = [];

for (let idx = 0; idx < batch.length; idx++) {
  const f = batch[idx];
  const p = path.join(dir, f);
  const t0 = Date.now();

  const r = spawnSync('node', [p], {
    encoding: 'utf8', timeout: 1800000, cwd: '.',
  });
  const out = (r.stdout || '') + (r.stderr || '');
  const ms = Date.now() - t0;

  /*
   * ★★★★★ 判读识别（第 98 项修正）。
   *
   * 〔★★★★ 为什么不能只用 `BREAK TEST OK`〕实测发现脚本格式不统一：
   * `break-test-a10.cjs` 用的是「五个安全属性的破坏全部被抓 + 无害改动仍通过: true」。
   * **-> 必须识别多种格式，否则会假报 NO_VERDICT。**
   */
  const okM = /BREAK TEST OK/.test(out);
  const failM = /SCENARIO MISMATCH/.test(out);
  const crashM = /^\s*(TypeError|ReferenceError|SyntaxError)/m.test(out);

  /* ★ 宽松判读行：`xxx: true` / `xxx: false`（中文冒号也支持） */
  const verdictTrue = /[:：]\s*true\s*$/m.test(out) || /\+\s*true\s*$/m.test(out);
  const verdictFalse = /[:：]\s*false\s*$/m.test(out) || /\+\s*false\s*$/m.test(out);

  let status;
  if (okM) status = 'OK';
  else if (failM) status = 'MISMATCH';
  else if (crashM) status = 'CRASH';
  else if (verdictFalse) status = 'MISMATCH';
  else if (verdictTrue) status = 'OK';
  else if (r.status === 0) status = 'OK(exit0)';
  else status = 'NO_VERDICT';

  /* ★ 抓 caught 数 */
  const caughtM = out.match(/(\d+) caught \+/);
  const caught = caughtM ? Number(caughtM[1]) : null;

  results.push({ f, status, caught, ms, exitCode: r.status });

  const dur = (ms / 1000).toFixed(1) + 's';
  console.log(`  [${idx + 1}/${batch.length}] ${f.padEnd(30)} ${status.padEnd(10)} caught=${caught === null ? '?' : caught} ${dur}`);
}

console.log('');
console.log('=== 汇总 ===');
const by = {};
for (const r of results) by[r.status] = (by[r.status] || 0) + 1;
for (const [k, v] of Object.entries(by)) console.log(`  ${k}: ${v}`);

const problems = results.filter((r) => !r.status.startsWith('OK'));
if (problems.length) {
  console.log('');
  console.log('=== 非 OK ===');
  for (const p of problems) console.log(`  ${p.f} -> ${p.status} (exit ${p.exitCode})`);
}

/* ★ 累积写入总报告 */
const reportPath = '.loop/fusion/.review-results.json';
let all_results = [];
if (fs.existsSync(reportPath)) {
  try { all_results = JSON.parse(fs.readFileSync(reportPath, 'utf8')); } catch (e) {}
}
for (const r of results) {
  const i = all_results.findIndex((x) => x.f === r.f);
  if (i >= 0) all_results[i] = r;
  else all_results.push(r);
}
fs.writeFileSync(reportPath, JSON.stringify(all_results, null, 2), 'utf8');
console.log('');
console.log(`累计已复核: ${all_results.length} / ${all.length}`);
