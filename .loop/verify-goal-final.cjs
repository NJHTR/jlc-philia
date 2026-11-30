#!/usr/bin/env node
/**
 * 目标达成总核验（最终一致性检查）。
 *
 * 〔为什么单独一个脚本〕
 * 目标有两个阶段、多条硬性要求。逐条核对比"看起来都做了"可靠。
 */

const { execFileSync } = require('child_process');
const fs = require('fs');

function sh(cmd, args, opts = {}) {
  try {
    const out = execFileSync(cmd, args, { encoding: 'utf8', stdio: 'pipe', timeout: 900000, ...opts });
    return { code: 0, out };
  } catch (e) {
    return { code: e.status === undefined ? 1 : e.status, out: (e.stdout || '') + (e.stderr || '') };
  }
}

const checks = [];
const ck = (name, ok, detail) => {
  checks.push({ name, ok, detail });
  console.log(`  ${ok ? '✓' : '✗'} ${name}${detail ? ' — ' + detail : ''}`);
};

console.log('=== 目标达成总核验 ===\n');

/* ── ① 文档 ── */
console.log('[第一段]');
const doc = fs.readFileSync('docs/permission-sandbox-design.md', 'utf8');
const ver = (doc.match(/完整设计 v([\d.]+)/) || [])[1];
ck('设计文档存在', doc.length > 100000, `${doc.split('\n').length} 行`);
ck('版本 ≥ v1.4（要求）', ver !== undefined && compareVer(ver, '1.4') >= 0, `v${ver}`);
ck('含实测数据', /实测|PASS|INCONCLUSIVE/.test(doc));

/* §18 十三项 */
const s18 = doc.split('\n').findIndex((l) => /###\s*18\.1/.test(l));
let s18rows = 0;
for (let i = s18 + 1; i < doc.split('\n').length; i += 1) {
  const l = doc.split('\n')[i];
  if (/^###/.test(l)) break;
  if (/^\|\s*\d+\s*\|/.test(l)) s18rows += 1;
}
ck('§18 的 13 项全部有条目', s18rows === 13, `${s18rows} 行`);

/* ── ② 探针脚本 ── */
const probes = fs.readdirSync('.loop').filter((f) => /^probe-.*\.cjs$/.test(f));
const rsProbes = fs.readdirSync('sandbox/src/bin').filter((f) => /^probe_.*\.rs$/.test(f));
ck('可重复探针脚本入仓（.cjs）', probes.length >= 20, `${probes.length} 个`);
ck('可重复探针脚本入仓（.rs）', rsProbes.length >= 4, `${rsProbes.length} 个`);

/* ── ③ 核验脚本 ── */
console.log('\n[核验脚本]');
const VERIFIES = [
  'verify-perm', 'verify-perm-facts', 'verify-perm-coverage', 'verify-goal',
  'verify-probe', 'verify-sandbox2', 'verify-acceptance', 'verify-acc-25-42',
  'verify-race-capacity', 'verify-callers', 'verify-prod-e2e', 'verify-log-complete',
];
let verifyFailed = 0;
for (const v of VERIFIES) {
  const r = sh('node', ['.loop/' + v + '.cjs']);
  if (r.code !== 0) { verifyFailed += 1; console.log(`  ✗ ${v} exit=${r.code}`); }
}
ck('核验脚本全绿', verifyFailed === 0, `${VERIFIES.length - verifyFailed}/${VERIFIES.length}`);

/* ── ④ 全量测试 ── */
console.log('\n[测试]');
const t = sh('node', ['--test', 'local/dist/test/*.test.js']);
const mTests = /# tests (\d+)/.exec(t.out);
const mFail = /# fail (\d+)/.exec(t.out);
ck('全量测试通过', mFail !== null && Number(mFail[1]) === 0, `${mTests?.[1] ?? '?'} tests, fail=${mFail?.[1] ?? '?'}`);
ck('测试数量 ≥ 1800', mTests !== null && Number(mTests[1]) >= 1800, mTests?.[1]);

/* ── ⑤ 破坏验证脚本 ── */
const destroys = fs.readdirSync('.loop').filter((f) => /^destroy-.*\.cjs$/.test(f));
ck('破坏验证脚本入仓', destroys.length >= 25, `${destroys.length} 个`);

/* ── ⑤b .loop/log 产物（目标明文要求） ── */
const logs = fs.readdirSync('.loop/log').filter((f) => /^\d{3}-.*\.md$/.test(f));
ck('.loop/log 逐轮日志存在', logs.length >= 100, `${logs.length} 个文件`);

/* ── ⑥ 构建产物 ── */
console.log('\n[构建产物]');
ck('沙箱 exe 存在', fs.existsSync('sandbox/target/release/jlc-sandbox.exe'));
ck('local dist 存在', fs.existsSync('local/dist/src/index.js'));

/* ── ⑦ 验收覆盖 ── */
console.log('\n[验收覆盖]');
const acc = sh('node', ['.loop/verify-acceptance.cjs']);
const mAnnot = /有显式标注：\s*(\d+) \/ (\d+)/.exec(acc.out);
ck('验收 38 条有测试（目标要求）', mAnnot !== null && Number(mAnnot[1]) >= 38, mAnnot?.[0]);

/* ── ⑧ 生产路径 ── */
console.log('\n[生产路径]');
const prod = sh('node', ['.loop/verify-prod-e2e.cjs']);
ck('生产路径装配实测', prod.code === 0, 'serve 启动 + provider 构造');

/* ── 汇总 ── */
const failed = checks.filter((c) => !c.ok);
console.log('\n================ 汇总 ================');
console.log(`  通过 ${checks.length - failed.length} / 失败 ${failed.length}`);
if (failed.length > 0) {
  console.log('\n失败项：');
  for (const f of failed) console.log(`  ✗ ${f.name} — ${f.detail ?? ''}`);
}
console.log('\n〔诚实说明〕');
console.log('  本脚本核对"目标明文的硬性要求"是否满足，');
console.log('  不评价实现质量 —— 那由各步骤的破坏验证保证。');
process.exit(failed.length === 0 ? 0 : 1);

function compareVer(a, b) {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const x = pa[i] ?? 0;
    const y = pb[i] ?? 0;
    if (x !== y) return x - y;
  }
  return 0;
}
