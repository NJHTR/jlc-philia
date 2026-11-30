/**
 * 复核：上一个探针里，孙进程**是否真的继承了 stdout 管道**？
 *
 * 〔为什么要复核〕
 * 上一个探针 0.1 秒返回 —— 我判断「不挂死」。
 * 但那可能是因为：孙进程的 stdio 我用的是 `["ignore","inherit","inherit"]`，
 * 而 `inherit` 在 Node 里继承的是**父进程的 fd**——
 * 若父进程的 stdout 是管道，孙进程就持有那个管道句柄。
 *
 * **必须确认孙进程真的持有管道，测试才算有效。**
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const DIST = path.join(__dirname, '..', '..', 'local', 'dist', 'src');

(async () => {
  const { execConfined } = await import('file://' + path.join(DIST, 'sandbox-exec.js').replace(/\\/g, '/'));

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p4b-'));
  console.log('=== 复核：孙进程是否持有 stdout 管道 ===\n');

  /*
   * 让孙进程明确往 stdout 写一句话，**在子进程退出之后**写。
   * 若 execConfined 的 stdout 里出现这句话 → 孙进程确实持有管道。
   */
  const script = [
    'const { spawn } = require("child_process");',
    /* 孙进程：睡 2 秒后往 stdout 写标记 */
    'const code = "setTimeout(()=>{console.log(\'GRANDCHILD_WROTE\')},2000)";',
    'const g = spawn(process.execPath, ["-e", code], { stdio: ["ignore","inherit","inherit"] });',
    'console.log("PARENT_EXITING gcpid=" + g.pid);',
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
  const r = await execConfined(cmd, { timeoutMs: 15000 });
  const elapsed = (Date.now() - t0) / 1000;

  const out = String(r.stdout ?? '');
  console.log(`耗时: ${elapsed.toFixed(2)} 秒`);
  console.log(`exitCode: ${r.exitCode}`);
  console.log(`stdout 全文:`);
  for (const line of out.split('\n')) if (line.trim()) console.log('    ' + line.trim());

  const gotParent = out.includes('PARENT_EXITING');
  const gotGrand = out.includes('GRANDCHILD_WROTE');

  console.log('\n=== 判读 ===');
  console.log(`父进程输出被捕获: ${gotParent}`);
  console.log(`★ 孙进程输出被捕获（证明持有管道）: ${gotGrand}`);
  console.log('');
  if (gotGrand) {
    console.log('**孙进程确实持有管道，且它的输出被捕获了。**');
    console.log('→ 说明 execConfined 等到了孙进程写完（2 秒）才返回。');
    console.log('→ 那 0.1 秒的上一个测试**没有真正触发挂死场景**（孙进程没写东西）。');
  } else if (gotParent) {
    console.log('孙进程输出未被捕获 —— 可能它写的时候管道已关闭（EPIPE）。');
    console.log('→ 那说明 execConfined 在子进程退出时就收尾了，没等孙进程。');
  } else {
    console.log('两者都没捕获 —— 异常，需要进一步分析。');
  }

  fs.rmSync(tmp, { recursive: true, force: true });
})().catch((e) => {
  console.error('失败:', e && e.message);
  process.exit(1);
});
