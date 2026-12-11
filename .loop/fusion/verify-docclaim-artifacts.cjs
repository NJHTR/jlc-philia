const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== doc v1.2 + claim fix artifact check ===\n');

console.log('[0] breaktest state');
const chk = spawnSync('node', ['.loop/fusion/check-breaktest-state.cjs'], { encoding: 'utf8', timeout: 120000 });
console.log('    ' + (chk.stdout || '').trim().split('\n').pop());
if (chk.status !== 0) process.exit(1);
console.log('    OK');

console.log('\n[1] build + tests');
const b = spawnSync('cargo', ['build', '--release'], { cwd: 'sandbox', encoding: 'utf8', timeout: 600000 });
console.log(`    build exit: ${b.status} -> ${b.status === 0 ? 'OK' : 'FAIL'}`);
if (b.status !== 0) process.exit(1);

const t = spawnSync('node', ['.loop/fusion/check-temp-leaks.cjs'], { encoding: 'utf8', timeout: 900000 });
const tout = (t.stdout || '') + (t.stderr || '');
const tm = tout.match(/tests: (ok|FAILED)\.? ?(\d+) passed/);
const pass = /NO TEMP LEAKS/.test(tout) && t.status === 0;
console.log(`    ${tm ? tm[2] + ' passed' : '?'} -> ${pass ? 'OK (0 leaks)' : 'FAIL'}`);
if (!pass) process.exit(1);

console.log('\n[2] design.md claim fix');
const d = fs.readFileSync(path.join('docs', 'permission-sandbox-design.md'), 'utf8').replace(/\r\n/g, '\n');
const dChecks = [
  ['no stale "误判 无"', !d.includes('| 误判 | **`"sandbox"` 关键词易误命中** | 应用打印相同方言会误判 | 无 |')],
  ['marked 有', d.includes('⚠️ **有（见下方更正）**')],
  ['correction section', d.includes('★★★★★ 更正（2026-12，阶段二第 89 项实测反证）')],
  ['reverse-proof recorded', d.includes('**用户命令自己 `exit 126`**')],
  ['ExitClass documented', d.includes('pub fn classify_exit(code: u32, from_sandbox: bool) -> ExitClass')],
  ['exit 5 ambiguity', d.includes('同一个数字 5、两种含义')],
  ['TS gap recorded', d.includes('误判**仍在 TS 侧存在**')],
  ['code block warns', d.includes('⚠️ n 也可能是 125/126（见下方更正）')],
];
for (const [n, ok] of dChecks) {
  console.log(`    * ${n}: ${ok ? 'OK' : 'FAIL'}`);
  if (!ok) process.exit(1);
}

console.log('\n[3] fusion doc v1.2');
const f = fs.readFileSync(path.join('docs', 'permission-sandbox-fusion-design.md'), 'utf8').replace(/\r\n/g, '\n');
const fChecks = [
  ['version v1.2', f.includes('版本 **v1.2**')],
  ['11.9 exists', f.includes('### 11.9 ★★★★★ 第 82-89 项小结（v1.2 追加）')],
  ['lists item 82', f.includes('| **82** |')],
  ['lists item 89', f.includes('| **89** |')],
  ['five defects section', f.includes('这八项发现的**五个真实缺陷**')],
  ['injection recorded', f.includes('**命令注入**')],
  ['exit ambiguity recorded', f.includes('**退出码语义歧义**')],
  ['no teardown recorded', f.includes('**会话生命周期无收尾**')],
  ['zero tests recorded', f.includes('**975 行关键路径零单测**')],
  ['doc counter-proof recorded', f.includes('一处**文档声称被实测反证**')],
  ['11 times pattern', f.includes('累计 **11 次**')],
  ['three lessons', f.includes('三个方法论教训')],
  ['covers override race', f.includes('破坏验证脚本会覆盖并发修改')],
  ['covers false-pass test', f.includes('通过但不是因为该测的逻辑生效')],
  ['covers verifier misjudgement', f.includes('校验脚本自身会误判')],
];
for (const [n, ok] of fChecks) {
  console.log(`    * ${n}: ${ok ? 'OK' : 'FAIL'}`);
  if (!ok) process.exit(1);
}

console.log('\n[4] code consistency');
const e = fs.readFileSync(path.join('sandbox', 'src', 'exit_code.rs'), 'utf8').replace(/\r\n/g, '\n');
const cChecks = [
  ['ExitClass', e.includes('pub struct ExitClass {')],
  ['classify_exit', e.includes('pub fn classify_exit(code: u32, from_sandbox: bool) -> ExitClass {')],
  ['map_spawn_failure', e.includes('pub fn map_spawn_failure(win32: u32) -> ExitClass {')],
];
for (const [n, ok] of cChecks) {
  console.log(`    * ${n}: ${ok ? 'OK' : 'FAIL'}`);
  if (!ok) process.exit(1);
}

console.log('\n[5] honest annotations');
const log1 = fs.readFileSync(path.join('.loop/log/exit-code-semantics.md'), 'utf8');
const honestChecks = [
  ['log records doc claim was wrong', log1.includes('「无」是**错的**')],
  ['log records root cause', log1.includes('退出码是**单一整数**')],
  ['log admits TS gap', log1.includes('消费方还没改')],
];
for (const [n, ok] of honestChecks) {
  console.log(`    * ${n}: ${ok ? 'OK' : 'FAIL'}`);
  if (!ok) process.exit(1);
}

console.log('\n[6] system');
const icacls = spawnSync('icacls', [process.env.TEMP], { encoding: 'utf8', timeout: 30000 });
console.log(`    TEMP ACL: ${(icacls.stdout || '').includes('(I)') ? 'OK' : 'FAIL'}`);
const leaks = fs.readdirSync(process.env.TEMP).filter((n) => n.startsWith('jlc-'));
console.log(`    temp leftovers: ${leaks.length} -> ${leaks.length === 0 ? 'OK' : 'FAIL'}`);
const ping = spawnSync('tasklist', ['/FI', 'IMAGENAME eq ping.exe', '/NH'], { encoding: 'utf8', timeout: 30000 });
console.log(`    orphan ping: ${/ping\.exe/i.test(ping.stdout || '') ? 'FAIL' : 'OK'}`);

console.log('\n[7] mapping');
const chkSrc = fs.readFileSync(path.join('.loop/fusion', 'check-breaktest-state.cjs'), 'utf8');
const names = (chkSrc.match(/\.bt-backup-[\w-]+'/g) || []);
const uniq = new Set(names);
console.log(`    * ${names.length} mappings, ${uniq.size} unique -> ${names.length === uniq.size ? 'OK' : 'DUP'}`);

console.log('\n=== verdict ===');
console.log('doc v1.2 + claim fix artifact check PASSED.');
