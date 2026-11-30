/**
 * 对照：纯 Node spawn（不经我们的 execConfined）在同样场景下 behave 如何？
 *
 * 〔为什么要这个对照〕
 * 上一个探针显示 execConfined 0.05 秒返回、孙进程输出未捕获。
 * 两种可能：
 *   ① 我们的代码有问题（应该等管道关闭但没等）→ 会丢输出
 *   ② Node 的 'close' 事件本来就在子进程退出时触发（pipe 由 node 自己管）
 *
 * 必须对照纯 Node 才能判断。
 */

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p4c-'));
console.log('=== 对照：纯 Node spawn（不经 execConfined）===\n');

const script = [
  'const { spawn } = require("child_process");',
  'const code = "setTimeout(()=>{console.log(\'GRANDCHILD_WROTE\')},2000)";',
  'const g = spawn(process.execPath, ["-e", code], { stdio: ["ignore","inherit","inherit"] });',
  'console.log("PARENT_EXITING gcpid=" + g.pid);',
  'process.exit(0);',
].join(' ');

const t0 = Date.now();
const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });

let out = '';
let err = '';
let exited = false;
let closed = false;
let exitAt = 0;
let closeAt = 0;

child.stdout.on('data', (d) => { out += d.toString(); });
child.stderr.on('data', (d) => { err += d.toString(); });

child.on('exit', (code) => {
  exited = true;
  exitAt = (Date.now() - t0) / 1000;
  console.log(`  'exit' 事件 @ ${exitAt.toFixed(2)} 秒, code=${code}`);
});

child.on('close', (code) => {
  closed = true;
  closeAt = (Date.now() - t0) / 1000;
  console.log(`  'close' 事件 @ ${closeAt.toFixed(2)} 秒, code=${code}`);
  console.log('');
  console.log(`stdout: ${out.replace(/\s+/g, ' ').trim()}`);
  const gotGrand = out.includes('GRANDCHILD_WROTE');
  console.log(`孙进程输出被捕获: ${gotGrand}`);
  console.log('');
  console.log('=== 判读 ===');
  console.log(`'exit' @ ${exitAt.toFixed(2)}s  →  'close' @ ${closeAt.toFixed(2)}s  差 ${(closeAt - exitAt).toFixed(2)}s`);
  if (Math.abs(closeAt - exitAt) < 0.5) {
    console.log('→ Node 的 close 与 exit **几乎同时** —— 说明 Node 不等孙进程持有的管道。');
    console.log('  因此我方 execConfined 用 close 是**等价于 exit**，不挂死，但**会丢孙进程输出**。');
  } else {
    console.log('→ close 明显晚于 exit —— Node 在等管道关闭。');
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

child.on('error', (e) => {
  console.error('spawn 失败:', e.message);
  fs.rmSync(tmp, { recursive: true, force: true });
});

/* 安全兜底：10 秒后强退 */
setTimeout(() => {
  if (!closed) {
    console.log('\n[10 秒未触发 close，强制退出]');
    child.kill('SIGKILL');
    fs.rmSync(tmp, { recursive: true, force: true });
    process.exit(0);
  }
}, 10000);
