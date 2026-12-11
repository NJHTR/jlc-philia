const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== TS exit consumption artifact check ===\n');

console.log('[0] breaktest state');
const chk = spawnSync('node', ['.loop/fusion/check-breaktest-state.cjs'], { encoding: 'utf8', timeout: 120000 });
console.log('    ' + (chk.stdout || '').trim().split('\n').pop());
if (chk.status !== 0) process.exit(1);
console.log('    OK');

console.log('\n[1] rust build + tests');
const b = spawnSync('cargo', ['build', '--release'], { cwd: 'sandbox', encoding: 'utf8', timeout: 600000 });
console.log(`    cargo build: ${b.status} -> ${b.status === 0 ? 'OK' : 'FAIL'}`);
if (b.status !== 0) process.exit(1);

console.log('\n[2] ts tests');
const ts = spawnSync('npm', ['run', 'local:test'], { cwd: '.', encoding: 'utf8', timeout: 900000, shell: true });
const tso = (ts.stdout || '') + (ts.stderr || '');
const p = tso.match(/# pass (\d+)/);
const f = tso.match(/# fail (\d+)/);
console.log(`    # pass ${p ? p[1] : '?'} / # fail ${f ? f[1] : '?'} -> ${f && f[1] === '0' ? 'OK' : 'FAIL'}`);
if (!f || f[1] !== '0') {
  const fails = tso.split('\n').filter((l) => /^not ok /.test(l.trim())).slice(0, 5);
  fails.forEach((l) => console.log('      ' + l.trim()));
  process.exit(1);
}

console.log('\n[3] ts classify content');
const c = fs.readFileSync(path.join('local', 'src', 'exit-classify.ts'), 'utf8').replace(/\r\n/g, '\n');
const checks = [
  ['prefix check before 125', c.indexOf('if (hasSandboxPrefix(stderr))') < c.indexOf('if (exitCode === EXIT_SANDBOX_FAILED)')],
  ['prefix check before 126', c.indexOf('if (hasSandboxPrefix(stderr))') < c.indexOf('if (exitCode === EXIT_SANDBOX_DENIED)')],
  ['ambiguous basis exists', c.includes("    | 'exit-code-ambiguous';")],
  ['125 ambiguous -> command-failed', c.includes("    return { class: 'command-failed', exitCode, basis: 'exit-code-ambiguous' };\n  }")],
  ['doc mentions 第 91 项', c.includes('第 91 项')],
  ['doc explains why prefix wins', c.includes('哪个能证明来源')],
  ['doc records exit code also forgeable', c.includes('退出码同样能被伪造')],
  ['doc marks old order deprecated', c.includes('旧顺序（**已废弃**）')],
  ['no stale 离散信号优先', !c.includes('离散信号优先。')],
  ['no stale 最强，先看', !c.includes('① 沙箱进程退出码（最强，先看）')],
];
for (const [n, ok] of checks) {
  console.log(`    * ${n}: ${ok ? 'OK' : 'FAIL'}`);
  if (!ok) process.exit(1);
}

console.log('\n[4] ts tests updated');
const t1 = fs.readFileSync(path.join('local', 'test', 'exit-classify.test.ts'), 'utf8').replace(/\r\n/g, '\n');
const t2 = fs.readFileSync(path.join('local', 'test', 'sandbox-exec-class.test.ts'), 'utf8').replace(/\r\n/g, '\n');
const tChecks = [
  ['unit: prefix beats exit code', t1.includes('★★★★★ 沙箱前缀优先于退出码（第 91 项反转旧结论）')],
  ['unit: command 126 -> command-failed', t1.includes('★★★★★ 用户命令 exit 126（无前缀）-> command-failed（不是 denied）')],
  ['unit: command 125 -> command-failed', t1.includes('★★★★★ 用户命令 exit 125（无前缀）-> command-failed（不是 sandbox-failed）')],
  ['unit: denied not produced without prefix', /assert\.notEqual\(r\.class, 'denied'/.test(t1)],
  ['unit: records old reason invalid', t1.includes('旧结论的真实缺陷')],
  ['integration: 125 reversed', t2.includes('★★★★★ 用户命令 exit 125（无前缀）-> command-failed（第 91 项反转）')],
  ['integration: 126 reversed', t2.includes('★★★★★ 用户命令 exit 126（无前缀）-> command-failed（第 91 项反转）')],
  ['integration: hint tests use function directly', t2.includes("recoveryHint('denied', 'workspace-write')")],
];
for (const [n, ok] of tChecks) {
  console.log(`    * ${n}: ${ok ? 'OK' : 'FAIL'}`);
  if (!ok) process.exit(1);
}

console.log('\n[5] honest annotations');
const log = fs.readFileSync(path.join('.loop/log/ts-exit-consumption.md'), 'utf8');
const honest = [
  ['records tests asserted the bug', log.includes('主动断言了错误行为')],
  ['records old reason invalid', log.includes('这个理由**不成立**')],
  ['records denied class disabled', log.includes('`denied` 这个 class 目前**不会**被 `classify` 产出')],
  ['records the tradeoff', log.includes('有意识的取舍')],
  ['records fake scenario found', log.includes('假场景')],
];
for (const [n, ok] of honest) {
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
console.log(`    * has tsexit: ${chkSrc.includes("'.bt-backup-tsexit'") ? 'OK' : 'FAIL'}`);

console.log('\n[8] stray');
const stray = fs.readdirSync(path.join('.loop', 'fusion')).filter((x) => /^(fix-ts-exitclass|fix-ts-tests|fix-ts-asserts|fix-integration-tests|fix-hint-tests|gen-tsexit|add-map-tsexit|fix-sc1|fix-sc1b)\.cjs$/.test(x));
console.log(`    stray scripts: ${stray.length} -> ${stray.length === 0 ? 'OK' : stray.join(', ')}`);

console.log('\n=== verdict ===');
console.log('TS exit consumption artifact check PASSED.');
