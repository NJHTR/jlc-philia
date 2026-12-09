const fs = require('fs');
const p = 'sandbox/src/ipc_pipe.rs';
const lines = fs.readFileSync(p, 'utf8').split('\n');

/* 找 pub struct IpcSession 的结尾，在其后插入 Debug impl */
const si = lines.findIndex((l) => l.includes('pub struct IpcSession {'));
if (si < 0) { console.log('IpcSession not found'); process.exit(1); }
console.log('IpcSession struct at', si + 1);

let d = 0, se = si;
for (let k = si; k < lines.length; k++) {
  d += (lines[k].match(/\{/g) || []).length;
  d -= (lines[k].match(/\}/g) || []).length;
  if (d === 0 && k > si) { se = k; break; }
}
console.log('struct ends at', se + 1);

const impl = [
  '',
  '/// 手动实现 Debug（不 derive —— 只打印可读字段，不碰裸句柄）。',
  'impl std::fmt::Debug for IpcSession {',
  '    fn fmt(&self, f: &mut std::fmt::Formatter<\'_>) -> std::fmt::Result {',
  '        f.debug_struct("IpcSession")',
  '            .field("helper_pid", &self.helper_pid)',
  '            .finish()',
  '    }',
  '}',
];

lines.splice(se + 1, 0, ...impl);
fs.writeFileSync(p, lines.join('\n'), 'utf8');
console.log('inserted Debug impl after line', se + 1);

const { spawnSync } = require('child_process');
const b = spawnSync('cargo', ['test', '--release', '--lib', 'ipc_pipe'], {
  cwd: 'sandbox', encoding: 'utf8', timeout: 600000,
});
const out = (b.stdout || '') + (b.stderr || '');
const errs = out.split('\n').filter((l) => /^error/.test(l.trim()));
if (errs.length) {
  errs.slice(0, 6).forEach((e) => console.log('  ' + e.trim()));
  for (const bl of out.split(/\n\n+/).filter((x) => x.includes('error')).slice(0, 3)) {
    console.log('\n' + bl.split('\n').slice(0, 9).join('\n'));
  }
} else {
  const m = out.match(/test result: (ok|FAILED)\. (\d+) passed; (\d+) failed/);
  console.log('\ntest:', m ? `${m[1]} ${m[2]} passed, ${m[3]} failed` : '(none)');
  for (const f of out.split('\n').filter((l) => /^test .* \.\.\. FAILED/.test(l.trim())).slice(0, 10)) {
    console.log('  ' + f.trim());
  }
  for (const l of out.split('\n')) {
    if (/panicked at/.test(l)) console.log('  ' + l.trim());
  }
}
