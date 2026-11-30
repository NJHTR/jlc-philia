/**
 * 实测：子进程退出但孙进程持有 stdout 管道时，execConfined 会不会挂死？
 *
 * 〔为什么必须测〕
 * 我方用 `child.on('close')` —— 那要**所有 stdio 关闭**后才触发。
 * 若孙进程继承了 stdout 管道并一直活着，close 永不触发。
 *
 * 源码里有 timeout 兜底（timer + scheduleSettleAfterKill），
 * 但那要等满 timeoutMs（默认 120 秒）。
 *
 * 若真是这样：**一个后台进程能让命令挂 120 秒** —— 那是真实的性能/可用性问题。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const DIST = path.join(__dirname, '..', '..', 'local', 'dist', 'src');

(async () => {
  const { execConfined } = await import('file://' + path.join(DIST, 'sandbox-exec.js').replace(/\\/g, '/'));

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p4-'));
  console.log('=== P4 实测：孙进程持有管道是否挂死 ===\n');

  /*
   * 场景：cmd 起 node，node 再起一个「睡 60 秒」的孙进程（继承 stdout），
   *       然后 node 自己立刻退出。
   *
   * 预期（若设计有缺陷）：close 迟迟不触发 → 等满 timeoutMs
   * 预期（若设计正确）：子进程退出后很快返回
   */
  const script = [
    'const { spawn } = require("child_process");',
    'const g = spawn(process.execPath, ["-e", "setTimeout(()=>{},60000)"], { stdio: ["ignore","inherit","inherit"] });',
    'console.log("CHILD_SPAWNED_GRANDCHILD pid=" + g.pid);',
    'process.exit(0);',
  ].join(' ');

  const cmd = {
    program: process.execPath,
    args: ['-e', script],
    cwd: tmp,
    env: { PATH: process.env.PATH ?? '', SystemRoot: process.env.SystemRoot ?? '' },
    backend: 'none',
    enforcement: 'partial',
    pidTreeCleanup: 'none',
    mode: 'workspace-write',
  };

  const t0 = Date.now();
  const r = await execConfined(cmd, { timeoutMs: 15000 });   // 用 15 秒而非 120 秒，减少等待
  const elapsed = (Date.now() - t0) / 1000;

  console.log(`实际耗时: ${elapsed.toFixed(1)} 秒（timeoutMs=15000 = 15 秒）`);
  console.log(`exitCode: ${r.exitCode}`);
  console.log(`stdout  : ${String(r.stdout ?? '').replace(/\s+/g, ' ').slice(0, 120)}`);

  console.log('\n=== 判读 ===');
  if (elapsed < 3) {
    console.log('✓ 子进程退出后很快返回 —— 没有挂死问题');
  } else if (elapsed >= 14) {
    console.log('✗ **挂死了** —— 等满了 timeoutMs');
    console.log('  说明 child.on("close") 没触发（孙进程持有管道）');
    console.log('  → 真实影响：一个后台进程让命令挂满 timeout（默认 120 秒）');
    console.log('  → 修复方向：用 on("exit") 拿退出码，stdio 关闭单独等待且有短超时');
  } else {
    console.log(`? 耗时 ${elapsed.toFixed(1)} 秒 —— 介于两者之间，需进一步分析`);
  }

  fs.rmSync(tmp, { recursive: true, force: true });
})().catch((e) => {
  console.error('失败:', e && e.message);
  if (e && e.stack) console.error(e.stack.split('\n').slice(0, 6).join('\n'));
  process.exit(1);
});
