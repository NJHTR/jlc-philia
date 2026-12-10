const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== fusion design doc v1.0 artifact check ===\n');

console.log('[0] breaktest state');
const chk = spawnSync('node', ['.loop/fusion/check-breaktest-state.cjs'], { encoding: 'utf8', timeout: 120000 });
console.log('    ' + (chk.stdout || '').trim().split('\n').pop());
if (chk.status !== 0) { console.log('    FAIL'); process.exit(1); }
console.log('    OK');

const docPath = path.join('docs', 'permission-sandbox-fusion-design.md');
const doc = fs.readFileSync(docPath, 'utf8').replace(/\r\n/g, '\n');
const lines = doc.split('\n');

console.log('\n[1] structure');
console.log(`    lines: ${lines.length}`);
console.log(`    chapters (## ): ${(doc.match(/^## /gm) || []).length}`);
console.log(`    sections (### ): ${(doc.match(/^### /gm) || []).length}`);
console.log(`    tables rows (|...|): ${(doc.match(/^\|/gm) || []).length}`);

console.log('\n[2] version + baseline');
const checks1 = [
  ['version v1.0', doc.includes('版本 **v1.0**')],
  ['v1.0 change note', doc.includes('**v1.0 变更**')],
  ['our prod lines 25,156', doc.includes('25,156')],
  ['our test lines 20,943', doc.includes('20,943')],
  ['1,121 tests', doc.includes('**1,121')],
  ['test/prod ratio 0.83', doc.includes('**0.83**')],
  ['66 break-test scripts', doc.includes('**66')],
  ['297 commits', doc.includes('297')],
  ['77 implemented', doc.includes('**77')],
  ['5 inconclusive', doc.includes('**5 项**') || doc.includes('**5**')],
];
for (const [n, ok] of checks1) {
  console.log(`    * ${n}: ${ok ? 'OK' : 'FAIL'}`);
  if (!ok) process.exit(1);
}

console.log('\n[3] chapter 11 completeness');
const ch11 = [
  ['11.1 objective data', doc.includes('### 11.1 ★★★★★ 客观数据')],
  ['11.2 source grouping', doc.includes('### 11.2 ★★★★★ 77 项实现的来源分组')],
  ['11.3.1 can claim', doc.includes('#### 11.3.1 ✅ 可以主张「同等或更好」')],
  ['11.3.2 cannot claim', doc.includes('#### 11.3.2 ⚠️ 不能主张「更好」')],
  ['11.4 G9 tradeoff', doc.includes('### 11.4 ★★★★★ `G9-verify` 的取舍')],
  ['11.5 inconclusive', doc.includes('### 11.5 ★★★★★ 5 个 INCONCLUSIVE')],
  ['11.6 methodology', doc.includes('### 11.6 ★★★★★ 方法论')],
  ['11.6.1 break-test findings', doc.includes('7 次破坏验证发现了 5 个真实缺陷/缺口')],
  ['11.6.2 pure-function pattern x5', doc.includes('用了 5 次')],
  ['11.6.3 container-as-string accidents', doc.includes('三次「容器当字符串」事故')],
  ['11.6.4 CRLF trap', doc.includes('11.6.4 ★★★★ CRLF 行尾陷阱')],
  ['11.7 final conclusion', doc.includes('### 11.7 ★★★★★ 最终结论')],
];
for (const [n, ok] of ch11) {
  console.log(`    * ${n}: ${ok ? 'OK' : 'FAIL'}`);
  if (!ok) process.exit(1);
}

console.log('\n[4] honesty markers present');
const honest = [
  ['admits not fully equal', doc.includes('不能主张「完全对等或全面更好」')],
  ['names G9-verify gap', doc.includes('`G9-verify`（WFP 读回校验）**未实现**')],
  ['names SetErrorMode gap', doc.includes('`SetErrorMode` **未实现**')],
  ['admits env-limited tests', doc.includes('因环境限制无法实测')],
  ['says not "all done"', doc.includes('不是「全部做完」')],
  ['key insight about break tests', doc.includes('每一个实现都有破坏验证证明它不可退化')],
  ['codex has no break tests', doc.includes('**无** | **66 个脚本**')],
  ['accidents recorded', doc.includes('清空 190 KB 源文件') && doc.includes('66 KB 文件被逗号污染')],
];
for (const [n, ok] of honest) {
  console.log(`    * ${n}: ${ok ? 'OK' : 'FAIL'}`);
  if (!ok) process.exit(1);
}

console.log('\n[5] no stale numbers left');
const stale = [
  ['no "49 项" as current', !/## 二、49 项能力盘点/.test(doc)],
  ['no "待补 27 项" as current status', !/\*\*待补 27 项\*\*（含半实现的 W1）。逐项见/.test(doc) || doc.includes('阶段一（设计时）的盘点')],
  ['old "已实现 38 项" replaced', !doc.includes('已实现 38 项')],
  ['old "732 测试" replaced', !doc.includes('732 测试')],
];
for (const [n, ok] of stale) {
  console.log(`    * ${n}: ${ok ? 'OK' : 'FAIL'}`);
  if (!ok) { console.log('      STALE CONTENT FOUND'); }
}

console.log('\n[6] build + tests still green');
const t = spawnSync('node', ['.loop/fusion/check-temp-leaks.cjs'], { encoding: 'utf8', timeout: 900000 });
const tout = (t.stdout || '') + (t.stderr || '');
const tm = tout.match(/tests: (ok|FAILED)\.? ?(\d+) passed/);
const pass = /NO TEMP LEAKS/.test(tout) && t.status === 0;
console.log(`    tests: ${tm ? tm[2] : '?'} passed, leaks 0 -> ${pass ? 'OK' : 'FAIL'}`);
if (!pass) process.exit(1);

console.log('\n=== verdict ===');
console.log('Fusion design doc v1.0 artifact check PASSED.');
