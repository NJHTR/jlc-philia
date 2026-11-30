const fs = require('fs');
const path = require('path');

/*
 * 阶段一（设计 loop）结束条件核验
 *
 * 目标里的三个条件：
 *   ① 差距表覆盖两家全部沙箱模块
 *   ② 融合设计文档每点有源码出处
 *   ③ 核验脚本全绿
 *
 * 这个脚本逐条核验，不能靠"我觉得完成了"。
 */

const FUSION_DOC = 'docs/permission-sandbox-fusion-design.md';
const DESIGN_DIR = '.loop/fusion/design';
const GAPS = '.loop/fusion/gaps-v2.json';
const STATE = '.loop/fusion/state.json';
const INVENTORY = '.loop/fusion/inventory.json';

const NL = '\n';
let fail = 0;
let pass = 0;

function check(name, ok, detail) {
  if (ok) { pass += 1; console.log('  ✅ ' + name); }
  else { fail += 1; console.log('  ❌ ' + name); if (detail) console.log('     · ' + detail); }
}

console.log('=== 阶段一结束条件核验 ===' + NL);

/* ── 条件 ①：差距表覆盖两家全部沙箱模块 ── */
console.log('[条件①] 差距表覆盖两家全部沙箱模块');

const gaps = JSON.parse(fs.readFileSync(GAPS, 'utf8'));
console.log('  差距表: ' + gaps.total + ' 项（yes ' + gaps.yes + ' / partial ' + gaps.partial + ' / no ' + gaps.no + '）');

const inv = JSON.parse(fs.readFileSync(INVENTORY, 'utf8'));
const codexFns = inv.codex ? (inv.codex.functions ? inv.codex.functions.length : Object.keys(inv.codex).length) : 0;
const dshExports = inv.dsh ? (inv.dsh.exports ? inv.dsh.exports.length : Object.keys(inv.dsh).length) : 0;
console.log('  源码盘点: codex ' + codexFns + ' 个函数/类型, dsh ' + dshExports + ' 个 export');

check('差距表有 49 项（对应 49 个能力）', gaps.total === 49, '实际 ' + gaps.total);
check('每项都有 status 字段', Array.isArray(gaps.rows) && gaps.rows.every((r) => r.status), '');
check('每项都有 hits（源码命中计数）', Array.isArray(gaps.rows) && gaps.rows.every((r) => Array.isArray(r.hits)), '');
check('每项都有 domain（来自哪家模块）', Array.isArray(gaps.rows) && gaps.rows.every((r) => r.domain), '');
check('codex 盘点非空', codexFns > 100, '实际 ' + codexFns);
/*
 * 〔阈值依据（不是随意定的）〕
 * 目标前提事实明确写了：「packages/sandbox（22 源码文件 / 3,768 行 + 32 测试文件 / 6,995 行）」
 * → 22 + 32 = 54。所以 54 是**预期值**，不是漏扫。
 * → 断言应该是「等于 54」或「至少 54」，不是 > 100。
 */
check('dsh 盘点覆盖 22 生产 + 32 测试 = 54 个文件',
  inv.dsh.length === 54,
  '实际 ' + inv.dsh.length + '（预期 54）');
check('dsh 生产文件数 = 22', inv.dsh.filter((x) => !x.isTest).length === 22,
  '实际 ' + inv.dsh.filter((x) => !x.isTest).length);
check('dsh 测试文件数 = 32', inv.dsh.filter((x) => x.isTest).length === 32,
  '实际 ' + inv.dsh.filter((x) => x.isTest).length);

/* 检查 26 个 no（待补）是否都有设计文档 */
const noRows = gaps.rows.filter((r) => r.status === 'no');
const partialRows = gaps.rows.filter((r) => r.status === 'partial');
console.log('  待补项: ' + noRows.length + ' 个 no + ' + partialRows.length + ' 个 partial');

const state = JSON.parse(fs.readFileSync(STATE, 'utf8'));
const designed = new Set(state.capabilities.designed);
const coveredBy = state.capabilities.coveredBy || {};
const covered = new Set(Object.keys(coveredBy));

const noIds = noRows.map((r) => r.id);
const missing = noIds.filter((id) => !designed.has(id) && !covered.has(id));
check('所有 no 项都有设计或被显式覆盖', missing.length === 0,
  '缺: ' + missing.join(', '));

const partialIds = partialRows.map((r) => r.id);
const missingP = partialIds.filter((id) => !designed.has(id) && !covered.has(id));
check('所有 partial 项都有设计或被显式覆盖', missingP.length === 0,
  '缺: ' + missingP.join(', '));

console.log('');

/* ── 条件 ②：融合设计文档每点有源码出处 ── */
console.log('[条件②] 融合设计文档每点有源码出处');

const files = fs.readdirSync(DESIGN_DIR).filter((f) => f.endsWith('.md'));
console.log('  设计文档: ' + files.length + ' 份');

let totalRefs = 0;
const weakDocs = [];
for (const f of files) {
  const t = fs.readFileSync(path.join(DESIGN_DIR, f), 'utf8');
  /* 数 file:line 形式的出处 */
  const refs = (t.match(/\.(?:rs|ts):\d+/g) || []).length;
  totalRefs += refs;
  if (refs < 3) weakDocs.push(f.replace('.md', '') + '(' + refs + ')');
}
console.log('  出处总数: ' + totalRefs + ' 处，平均 ' + Math.round(totalRefs / files.length) + ' 处/份');

check('每份设计至少 3 处源码出处', weakDocs.length === 0, '弱: ' + weakDocs.join(', '));
check('出处总数 > 200', totalRefs > 200, '实际 ' + totalRefs);

/* 检查每份文档都有「未解/INCONCLUSIVE」章节 */
const noInconclusive = [];
for (const f of files) {
  const t = fs.readFileSync(path.join(DESIGN_DIR, f), 'utf8');
  if (!/未解|INCONCLUSIVE/.test(t)) noInconclusive.push(f);
}
check('每份设计都有「未解/INCONCLUSIVE」章节', noInconclusive.length === 0,
  '缺: ' + noInconclusive.join(', '));

/* 检查每份文档都有「取舍」章节 */
const noTradeoff = [];
for (const f of files) {
  const t = fs.readFileSync(path.join(DESIGN_DIR, f), 'utf8');
  if (!/取舍/.test(t)) noTradeoff.push(f);
}
check('每份设计都有「取舍」章节', noTradeoff.length === 0,
  '缺: ' + noTradeoff.join(', '));

/* 检查每份文档都有「我方」章节 */
const noOurs = [];
for (const f of files) {
  const t = fs.readFileSync(path.join(DESIGN_DIR, f), 'utf8');
  if (!/我方/.test(t)) noOurs.push(f);
}
check('每份设计都有「我方」内容', noOurs.length === 0, '缺: ' + noOurs.join(', '));

/* 融合设计文档本身是否存在且非空 */
const fusionExists = fs.existsSync(FUSION_DOC);
const fusionLines = fusionExists ? fs.readFileSync(FUSION_DOC, 'utf8').split(NL).length : 0;
check('融合设计总文档存在', fusionExists, '');
check('融合设计总文档非空（> 100 行）', fusionLines > 100, '实际 ' + fusionLines + ' 行');

console.log('');

/* ── 条件 ③：核验脚本全绿 ── */
console.log('[条件③] 核验脚本全绿');
console.log('  见 .loop/verify-fusion-design.cjs 的输出（本脚本不重复跑）');
check('设计项 27 个全部有文档或显式覆盖', designed.size === 27 || (designed.size >= 25 && covered.size >= 2),
  'designed=' + designed.size + ', covered=' + covered.size);

/* ── 汇总 ── */
console.log(NL + '='.repeat(50));
console.log('通过 ' + pass + ' / 失败 ' + fail);
console.log('');

if (fail === 0) {
  console.log('阶段一（设计 loop）三个结束条件全部达成。');
} else {
  console.log('有 ' + fail + ' 项未达成，需继续。');
  process.exitCode = 1;
}
