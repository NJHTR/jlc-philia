const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== fusion design doc v1.1 artifact check ===\n');

console.log('[0] breaktest state');
const chk = spawnSync('node', ['.loop/fusion/check-breaktest-state.cjs'], { encoding: 'utf8', timeout: 120000 });
console.log('    ' + (chk.stdout || '').trim().split('\n').pop());
if (chk.status !== 0) process.exit(1);
console.log('    OK');

const doc = fs.readFileSync(path.join('docs', 'permission-sandbox-fusion-design.md'), 'utf8').replace(/\r\n/g, '\n');

console.log('\n[1] structure');
console.log(`    lines: ${doc.split('\n').length}`);
console.log(`    chapters: ${(doc.match(/^## /gm) || []).length}`);
console.log(`    sections: ${(doc.match(/^### /gm) || []).length}`);

console.log('\n[2] v1.1 version + change note');
const c1 = [
  ['version v1.1', doc.includes('版本 **v1.1**')],
  ['change note present', doc.includes('**v1.1 变更**')],
  ['lists 3 changes', doc.includes('**v1.1 变更**（三项）')],
];
for (const [n, ok] of c1) { console.log(`    * ${n}: ${ok ? 'OK' : 'FAIL'}`); if (!ok) process.exit(1); }

console.log('\n[3] ★★★★★ the corrected wrong reference');
const c2 = [
  ['admits inference was written as codex practice', doc.includes('这是**我方的推断被误写成 codex 的做法**')],
  ['says search found nothing', doc.includes('均未找到')],
  ['names real codex location', doc.includes('setup_provisioning/firewall.rs:403-421')],
  ['shows COM API', doc.includes('INetFwRule3.LocalUserAuthorizedList')],
  ['no stale FwpmFilterGetByKey0 as codex practice', !doc.includes('**〔codex 的做法〕** `FwpmFilterGetByKey0`')],
  ['no stale row claiming codex has it', !doc.includes('| ✅ `FwpmFilterGetByKey0` + 条件比对 |')],
];
for (const [n, ok] of c2) { console.log(`    * ${n}: ${ok ? 'OK' : 'FAIL'}`); if (!ok) process.exit(1); }

console.log('\n[4] WFP verify: two-layer split');
const c3 = [
  ['COM layer row', doc.includes('WFP 读回校验（COM 层）')],
  ['WFP layer row', doc.includes('WFP 读回校验（WFP 层）')],
  ['says codex has none at WFP layer', doc.includes('❌ **codex 无**（`wfp.rs` 452 行无任何读回）')],
  ['says ours is better at WFP layer', doc.includes('**我方更好**')],
];
for (const [n, ok] of c3) { console.log(`    * ${n}: ${ok ? 'OK' : 'FAIL'}`); if (!ok) process.exit(1); }

console.log('\n[5] SetErrorMode moved to implemented');
const c4 = [
  ['SetErrorMode implemented row', doc.includes('| **`SetErrorMode`** | ✅ **已实现**（第 81 项）')],
  ['SetErrorMode no longer in "cannot claim"', !doc.includes('| **`SetErrorMode`** | ❌ 未实现')],
];
for (const [n, ok] of c4) { console.log(`    * ${n}: ${ok ? 'OK' : 'FAIL'}`); if (!ok) process.exit(1); }

console.log('\n[6] section 11.4 rewrite');
const c5 = [
  ['11.4 retitled', doc.includes('### 11.4 ★★★★★ `G9-verify` 的状态（v1.1 大改）')],
  ['11.4.1 correction', doc.includes('#### 11.4.1 ★★★★★ 先纠正一处错误引用（重要）')],
  ['11.4.2 codex real', doc.includes('#### 11.4.2 codex 的真正做法（`firewall.rs:403-421`）')],
  ['11.4.3 our impl', doc.includes('#### 11.4.3 我方实现（第 79/80 项）')],
  ['11.4.4 honest', doc.includes('#### 11.4.4 ★★★★★ 如实标注：接线完成 ≠ 生效')],
  ['11.4.5 capability gap', doc.includes('#### 11.4.5 ★★★★ 本轮发现的一处真实功能差异')],
];
for (const [n, ok] of c5) { console.log(`    * ${n}: ${ok ? 'OK' : 'FAIL'}`); if (!ok) process.exit(1); }

console.log('\n[7] honesty markers');
const c6 = [
  ['wiring != effective', doc.includes('接线完成 ≠ 生效')],
  ['actual effect = no verification', doc.includes('实际效果 = 没有校验')],
  ['ConditionSpec gap stated', doc.includes('**`ConditionSpec` 只有 `User` 一种**')],
  ['still says not fully equal', doc.includes('不能主张「完全对等或全面更好」')],
  ['4 env-limited scenarios', doc.includes('4 个场景**因环境限制无法实测**')],
  ['no longer says G9 fully unimplemented', !doc.includes('> · `G9-verify`（WFP 读回校验）**未实现**')],
];
for (const [n, ok] of c6) { console.log(`    * ${n}: ${ok ? 'OK' : 'FAIL'}`); if (!ok) process.exit(1); }

console.log('\n[8] section 11.8 added');
const c7 = [
  ['11.8 exists', doc.includes('### 11.8 ★★★★★ 第 79-81 项小结（v1.1 追加）')],
  ['lists item 79', doc.includes('| **第 79 项** |')],
  ['lists item 80', doc.includes('| **第 80 项** |')],
  ['lists item 81', doc.includes('| **第 81 项** |')],
  ['6 times pattern', doc.includes('本项目累计用了 **6 次**')],
];
for (const [n, ok] of c7) { console.log(`    * ${n}: ${ok ? 'OK' : 'FAIL'}`); if (!ok) process.exit(1); }

console.log('\n[9] build + tests still green');
const t = spawnSync('node', ['.loop/fusion/check-temp-leaks.cjs'], { encoding: 'utf8', timeout: 900000 });
const tout = (t.stdout || '') + (t.stderr || '');
const tm = tout.match(/tests: (ok|FAILED)\.? ?(\d+) passed/);
const pass = /NO TEMP LEAKS/.test(tout) && t.status === 0;
console.log(`    tests: ${tm ? tm[2] : '?'} passed, leaks 0 -> ${pass ? 'OK' : 'FAIL'}`);
if (!pass) process.exit(1);

console.log('\n=== verdict ===');
console.log('Fusion design doc v1.1 artifact check PASSED.');
