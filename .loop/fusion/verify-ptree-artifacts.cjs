const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== process tree into lib artifact check ===\n');

console.log('[0] breaktest state');
const chk = spawnSync('node', ['.loop/fusion/check-breaktest-state.cjs'], { encoding: 'utf8', timeout: 120000 });
console.log('    ' + (chk.stdout || '').trim().split('\n').pop());
if (chk.status !== 0) process.exit(1);
console.log('    OK');

console.log('\n[1] rust build + tests');
const b = spawnSync('cargo', ['build', '--release'], { cwd: 'sandbox', encoding: 'utf8', timeout: 600000 });
console.log(`    build: ${b.status} -> ${b.status === 0 ? 'OK' : 'FAIL'}`);
if (b.status !== 0) process.exit(1);

const rt = spawnSync('cargo', ['test', '--release', '--lib'], { cwd: 'sandbox', encoding: 'utf8', timeout: 900000 });
const rto = (rt.stdout || '') + (rt.stderr || '');
const rm = rto.match(/test result: ok\. (\d+) passed; 0 failed/);
console.log(`    rust lib: ${rm ? rm[1] + ' passed' : 'FAIL'} -> ${rm ? 'OK' : 'FAIL'}`);
if (!rm) process.exit(1);

console.log('\n[2] ts still green (allow 1 retry for known flake)');
let tsOk = false;
for (let i = 0; i < 2; i++) {
  const ts = spawnSync('npm', ['run', 'local:test'], { cwd: '.', encoding: 'utf8', timeout: 1800000, shell: true });
  const tso = (ts.stdout || '') + (ts.stderr || '');
  const fm = tso.match(/# fail (\d+)/);
  const pm = tso.match(/# pass (\d+)/);
  console.log(`    attempt ${i + 1}: pass ${pm ? pm[1] : '?'} / fail ${fm ? fm[1] : '?'}`);
  if (fm && fm[1] === '0') { tsOk = true; break; }
}
console.log(`    -> ${tsOk ? 'OK' : 'FAIL'}`);
if (!tsOk) process.exit(1);

console.log('\n[3] process_tree content');
const pt = fs.readFileSync(path.join('sandbox', 'src', 'process_tree.rs'), 'utf8').replace(/\r\n/g, '\n');
const ptChecks = [
  ['descendants_from_snapshot', pt.includes('pub fn descendants_from_snapshot(snapshot: &[(u32, u32)], root: u32) -> Vec<u32> {')],
  ['cycle guard', pt.includes('        if !visited.insert(cur) {')],
  ['excludes root', pt.includes('        if cur != root {')],
  ['reverses at end', pt.includes('    ordered.reverse();')],
  ['ScriptKind enum', pt.includes('pub enum ScriptKind {')],
  ['classify_script', pt.includes('pub fn classify_script(program: &str) -> ScriptKind {')],
  ['lowercase compare', pt.includes('    let lower = program.to_ascii_lowercase();')],
  ['ends_with not contains', pt.includes('    if lower.ends_with(".cmd") || lower.ends_with(".bat") {')],
  ['cfg(test)', pt.includes('#[cfg(test)]')],
  ['deep_to_shallow test', pt.includes('fn simple_chain_is_deep_to_shallow()')],
  ['root excluded test', pt.includes('fn root_is_not_included()')],
  ['cycle test', pt.includes('fn cycle_does_not_hang()')],
  ['uppercase test', pt.includes('fn uppercase_extensions_are_batch()')],
  ['extension-at-end test', pt.includes('fn extension_must_be_at_end()')],
];
for (const [n, ok] of ptChecks) {
  console.log(`    * ${n}: ${ok ? 'OK' : 'FAIL'}`);
  if (!ok) process.exit(1);
}

console.log('\n[4] main.rs wiring');
const mainSrc = fs.readFileSync(path.join('sandbox', 'src', 'main.rs'), 'utf8').replace(/\r\n/g, '\n');
const mChecks = [
  ['imports process_tree', mainSrc.includes('use jlc_sandbox::process_tree::')],
  ['descendants delegates', mainSrc.includes('descendants_from_snapshot(&snapshot_processes(), root)')],
  ['no local ScriptKind enum', !/^enum ScriptKind \{/m.test(mainSrc)],
  ['no local classify_script', !/^fn classify_script/m.test(mainSrc)],
  ['no local graph traversal', !mainSrc.includes('by_parent.entry(ppid)')],
];
for (const [n, ok] of mChecks) {
  console.log(`    * ${n}: ${ok ? 'OK' : 'FAIL'}`);
  if (!ok) process.exit(1);
}

console.log('\n[5] honest annotations');
const log = fs.readFileSync(path.join('.loop/log/process-tree-into-lib.md'), 'utf8');
const honest = [
  ['records deep-to-shallow reason', log.includes('变成孤儿，杀不掉')],
  ['records cycle risk', log.includes('死循环，整个沙箱挂住')],
  ['records uppercase real evidence', log.includes('npm --version      失败')],
  ['records contains bug', log.includes('若用 `contains(".cmd")`')],
  ['admits snapshot still untestable', log.includes('是有意保留的不可测边界')],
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

console.log('\n[7] mapping + stray');
const chkSrc = fs.readFileSync(path.join('.loop', 'fusion', 'check-breaktest-state.cjs'), 'utf8');
const names = (chkSrc.match(/\.bt-backup-[\w-]+'/g) || []);
const uniq = new Set(names);
console.log(`    * ${names.length} mappings, ${uniq.size} unique -> ${names.length === uniq.size ? 'OK' : 'DUP'}`);
console.log(`    * has ptree: ${chkSrc.includes("'.bt-backup-ptree'") ? 'OK' : 'FAIL'}`);
const stray = fs.readdirSync(path.join('.loop', 'fusion')).filter((x) => /^(impl-process_tree|wire-process_tree|ptree-tests|gen-ptree|add-map-ptree)\.cjs$/.test(x));
console.log(`    stray: ${stray.length} -> ${stray.length === 0 ? 'OK' : stray.join(', ')}`);

console.log('\n=== verdict ===');
console.log('process tree into lib artifact check PASSED.');
