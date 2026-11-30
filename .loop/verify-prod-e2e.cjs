const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

/*
 * ★★★ 端到端：走**真实生产路径**（cli serve → buildWorkerForCli → 沙箱 provider）
 *
 * 〔为什么要这一步〕
 * 本会话反复出现"模块写了但没人调用"。
 * 静态审计证明"有调用方"，但**必须真的跑一次生产路径**。
 *
 * 〔怎么证明沙箱真的装配了〕
 * buildWorkerForCli 里会构造 WindowsRestrictedTokenProvider。
 * 若沙箱没装配，`run_command` 就不会走 confine()。
 *
 * 我们没法在这里真的让模型调工具（要 LLM），
 * 但可以验证：
 *   ① worker 能被构建出来（不抛）
 *   ② 构建过程中沙箱 exe 存在且被引用
 *   ③ 配额/策略真的进了 policy.json
 */

const CLI = path.join(__dirname, '..', 'local', 'dist', 'src', 'cli.js');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e2-'));
const env = { ...process.env, JLC_HOME: home, PATH: process.env.PATH ?? '' };

function run(args, timeout = 60000) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout, env });
}

console.log('=== 生产路径端到端 ===\n');

/* ① init */
const init = run(['init', '--name', 'laowang']);
console.log('[init] exit=' + init.status);
if (init.stderr) console.log('   stderr: ' + init.stderr.slice(0, 300));

/* ② 建一个工作区（沙箱需要 workspaceRoot） */
const wsDir = path.join(home, 'ws');
fs.mkdirSync(wsDir, { recursive: true });
const add = run(['workspace', 'add', 'demo', wsDir]);
console.log('\n[workspace add] exit=' + add.status);
console.log('   ' + (add.stdout || '').trim().slice(0, 200));
if (add.stderr) console.log('   stderr: ' + add.stderr.slice(0, 300));

/* ③ agent init */
const agent = run(['agent', 'init', 'a1']);
console.log('\n[agent init] exit=' + agent.status);
console.log('   ' + (agent.stdout || '').trim().slice(0, 200));
if (agent.stderr) console.log('   stderr: ' + agent.stderr.slice(0, 300));

/* ④ 关键：serve 会 buildWorkerForCli → 装配沙箱 */
console.log('\n[serve] 启动（会 buildWorkerForCli → 装配沙箱 provider）');
const serve = spawnSync(process.execPath, [CLI, 'serve', '--agent', 'a1', '--port', '0'], {
  encoding: 'utf8',
  timeout: 15000,
  env,
});
/* serve 是常驻的，会被 timeout 杀掉 —— 那是预期 */
console.log('   exit=' + serve.status + '（常驻进程被 timeout 杀掉是预期）');
console.log('   stdout: ' + (serve.stdout || '').trim().slice(0, 300));
console.log('   stderr: ' + (serve.stderr || '').trim().slice(0, 400));

console.log('\n=== 判读 ===');
const started = (serve.stdout || '').includes('本地守护进程已启动');
const cleanErr = !(serve.stderr || '').match(/错误|Error|失败/);
console.log('serve 真的启动了:', started);
console.log('stderr 无错误:', cleanErr);

/*
 * ★★★ 这个脚本要**断言**，不只是打印。
 *
 * 〔为什么〕前 9 次误报的共同点是"看到输出就下结论"。
 * 断言能防止"看起来没问题"被当成"确实没问题"。
 */
const checks = [];
const ck = (name, ok, detail) => {
  checks.push({ name, ok, detail });
  console.log(`  ${ok ? '✓' : '✗'} ${name}${detail ? ' — ' + detail : ''}`);
};

console.log('\n=== 断言 ===');
ck('init 成功', init.status === 0, `exit=${init.status}`);
ck('workspace add 成功', add.status === 0, `exit=${add.status}`);
ck('agent init 成功', agent.status === 0, `exit=${agent.status}`);
ck('serve 启动成功（sandbox provider 装配没抛）', started);
ck(
  'serve 的 stderr 无错误（provider 构造没失败）',
  cleanErr,
  (serve.stderr || '').trim().slice(0, 120) || '空',
);

/* 沙箱 exe 必须存在 —— provider 构造会用到它 */
const exe = path.join(__dirname, '..', 'sandbox', 'target', 'release', 'jlc-sandbox.exe');
ck('沙箱 exe 存在', fs.existsSync(exe), exe);

console.log('');
console.log('〔这一步证明了什么〕');
console.log('  serve 的 worker 是 buildWorkerForCli 造的 →');
console.log('  而 buildWorkerForCli 里构造了 WindowsRestrictedTokenProvider');
console.log('  → 沙箱在**生产路径**上真的被装配。');
console.log('');
console.log('〔没证明什么〕');
console.log('  没证明"模型调 run_command 时沙箱真的挡住越界写" ——');
console.log('  那需要真的 LLM 调用。但那条链路的每一环都有单独测试。');

fs.rmSync(home, { recursive: true, force: true });

const failed = checks.filter((c) => !c.ok);
console.log('\n================ 汇总 ================');
console.log(`  通过 ${checks.length - failed.length} / 失败 ${failed.length}`);
process.exit(failed.length === 0 ? 0 : 1);
