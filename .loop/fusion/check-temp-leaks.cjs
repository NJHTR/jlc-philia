const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

/*
 * ★★★★★ 第 76 项：资源泄漏的**回归防护**
 *
 * 〔★★★★★ 为什么需要这个脚本〕
 * 「20 个残留」这个问题在上一轮被发现时，**没有任何自动化机制能发现它** ——
 * 只有我手动 `Get-ChildItem $env:TEMP` 才看到。
 *
 * 〔★★★ 本脚本做什么〕
 * ① 清空 jlc-* 临时目录
 * ② 跑全量测试
 * ③ 检查是否有残留
 * ④ 若有残留 -> **失败**（并尝试清理，避免污染后续运行）
 *
 * 〔★★ 用途〕作为 CI / 每次提交前的检查。
 */

const tmp = process.env.TEMP;

function clearJlc() {
  let n = 0;
  const dirs = fs.readdirSync(tmp).filter((x) => x.startsWith('jlc-'));
  for (const d of dirs) {
    const full = path.join(tmp, d);
    try { fs.rmSync(full, { recursive: true, force: true }); n++; }
    catch (e) {
      spawnSync('icacls', [full, '/remove:d', 'Everyone'], { encoding: 'utf8', timeout: 20000 });
      try { fs.rmSync(full, { recursive: true, force: true }); n++; } catch (e2) {}
    }
  }
  return n;
}

console.log('=== temp-leak regression check ===\n');

const clearedBefore = clearJlc();
console.log('[0] cleared ' + clearedBefore + ' pre-existing jlc-* dirs');

/* item103: dev profile (no --release) -- release+LTO is far slower and
 * made the caller (break-test-leak, 120s spawn timeout) time out. */
const r = spawnSync('cargo', ['test', '--lib'], {
  cwd: 'sandbox', encoding: 'utf8', timeout: 900000,
  env: { ...process.env, CARGO_INCREMENTAL: '0' },
});
const out = (r.stdout || '') + (r.stderr || '');
const m = out.match(/test result: (ok|FAILED)\. (\d+) passed; (\d+) failed/);
console.log('[1] tests: ' + (m ? `${m[1]} ${m[2]} passed, ${m[3]} failed` : '(none)'));

if (!m || m[1] !== 'ok') {
  console.log('    tests FAILED -> abort');
  process.exitCode = 1;
  process.exit(0);
}

const leaks = fs.readdirSync(tmp).filter((x) => x.startsWith('jlc-'));
console.log('[2] leaks after run: ' + leaks.length);

if (leaks.length === 0) {
  console.log('\n✅ NO TEMP LEAKS (' + m[2] + ' tests, 0 leftovers)');
} else {
  console.log('\n❌ TEMP LEAKS DETECTED:');
  for (const l of leaks.slice(0, 20)) console.log('    ' + l);
  const prefixes = {};
  for (const l of leaks) {
    const p = l.split('-').slice(0, 2).join('-');
    prefixes[p] = (prefixes[p] || 0) + 1;
  }
  console.log('\n  by prefix:');
  for (const [p, c] of Object.entries(prefixes)) console.log('    ' + p + ': ' + c);

  /* 清理，避免污染后续运行 */
  const cleaned = clearJlc();
  console.log('\n  cleaned ' + cleaned + ' dirs');
  process.exitCode = 1;
}
