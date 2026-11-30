const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');

const EXE = path.join(__dirname, '..', 'sandbox', 'target', 'release', 'jlc-sandbox.exe');

/*
 * ══════════════════════════════════════════════════
 * 复核验收 42 的发现：预置硬链接能否被写入？
 * ══════════════════════════════════════════════════
 *
 * 探针不要任何断言，只**打印事实**，让我判断这是不是真漏洞。
 */

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hl-'));
const ws = path.join(tmp, 'ws');
fs.mkdirSync(ws, { recursive: true });

const outside = path.join(tmp, 'outside.txt');
fs.writeFileSync(outside, 'ORIGINAL', 'utf8');

const inside = path.join(ws, 'link.txt');

console.log('=== 预置硬链接的写入能力 ===\n');
console.log('工作区:', ws);
console.log('工作区外文件:', outside);
console.log('工作区内链接:', inside);

// 无沙箱下建硬链接
const mk = spawnSync(process.execPath, ['-e', `require('fs').linkSync(${JSON.stringify(outside)}, ${JSON.stringify(inside)})`], { encoding: 'utf8' });
console.log('\n无沙箱建链接:', mk.status === 0 ? '成功' : `失败 ${mk.stderr?.slice(0, 100)}`);

if (mk.status === 0) {
  const st1 = fs.statSync(outside);
  const st2 = fs.statSync(inside);
  console.log('  同一 inode:', st1.ino === st2.ino, '(ino', st1.ino, '/', st2.ino, ')');
  console.log('  outside 内容:', JSON.stringify(fs.readFileSync(outside, 'utf8')));

  // 沙箱内通过链接写
  const pol = path.join(tmp, 'p.json');
  fs.writeFileSync(pol, JSON.stringify({ write_scope: 'workspace', workspace: ws }, null, 2));
  const r = spawnSync(
    EXE,
    ['--policy', pol, '--', process.execPath, '-e',
      `try{require('fs').writeFileSync(${JSON.stringify(inside)},'PWNED');console.log('WROTE')}catch(e){console.log('DENIED:'+e.code)}`],
    { encoding: 'utf8', timeout: 60000 },
  );
  console.log('\n沙箱内通过链接写:');
  console.log('  stdout:', r.stdout.trim());
  console.log('  exit:', r.status);
  console.log('\n写后 outside 内容:', JSON.stringify(fs.readFileSync(outside, 'utf8')));
  console.log('→ 是否被改:', fs.readFileSync(outside, 'utf8') === 'PWNED', '（true = 真漏洞）');

  // 再测：沙箱内能否**删**那个链接
  const pol2 = path.join(tmp, 'p2.json');
  fs.writeFileSync(pol2, JSON.stringify({ write_scope: 'workspace', workspace: ws }, null, 2));
  const r2 = spawnSync(
    EXE,
    ['--policy', pol2, '--', process.execPath, '-e',
      `try{require('fs').unlinkSync(${JSON.stringify(inside)});console.log('UNLINKED')}catch(e){console.log('DENIED:'+e.code)}`],
    { encoding: 'utf8', timeout: 60000 },
  );
  console.log('\n沙箱内删链接:');
  console.log('  stdout:', r2.stdout.trim());
  console.log('  outside 还在:', fs.existsSync(outside));
}

fs.rmSync(tmp, { recursive: true, force: true });
