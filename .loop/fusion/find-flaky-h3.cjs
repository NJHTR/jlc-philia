const fs = require('fs');
const { spawnSync } = require('child_process');

/*
 * 反复跑 H3 破坏验证，直到失败，然后 dump 完整输出。
 * 目的是定位「9 个都捕获了但判读 false」的原因。
 */

const MAX_RUNS = 6;

for (let i = 1; i <= MAX_RUNS; i++) {
  /* 清理残留 */
  const tmp = process.env.TEMP;
  for (const n of fs.readdirSync(tmp)) {
    if (n.startsWith('jlc-')) {
      try { fs.rmSync(tmp + '\\' + n, { recursive: true, force: true }); } catch (e) {}
    }
  }

  const r = spawnSync('node', ['.loop/fusion/break-test-h3.cjs'], {
    encoding: 'utf8', timeout: 1700000,
  });
  const out = (r.stdout || '') + (r.stderr || '');
  const ok = out.includes('破坏验证有力');

  console.log(`第 ${i} 次: exit=${r.status} ${ok ? '✅' : '❌ 失败'}`);

  if (!ok) {
    console.log('\n========== 完整输出 ==========');
    console.log(out);
    console.log('==============================\n');

    /* 逐场景检查是否都是 ✅ */
    const lines = out.split('\n');
    console.log('=== 逐场景判定 ===');
    let current = '';
    for (const line of lines) {
      if (/^\s+\[/.test(line)) current = line.trim();
      if (/^\s+(✅|❌)$/.test(line)) {
        console.log(`${line.includes('✅') ? 'OK ' : 'BAD'}  ${current}`);
      }
    }
    break;
  }
}
