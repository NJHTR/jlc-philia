#!/usr/bin/env node
/**
 * 探针：execConfined 返回的结果里有没有分类？
 *
 * exit-classify.ts（第 6 步，25 条测试）已写好，
 * 但 ExecResult 只有 exitCode，没有 class 字段 —— 调用方必须自己判。
 */

const { execConfined } = require('../local/dist/src/sandbox-exec.js');
const fs = require('fs');
const os = require('os');
const path = require('path');

const EXE = path.join(__dirname, '..', 'sandbox', 'target', 'release', 'jlc-sandbox.exe');
const nodeExe = process.execPath;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-class-'));
const ws = path.join(tmp, 'ws');
fs.mkdirSync(ws, { recursive: true });
const policyPath = path.join(tmp, 'policy.json');
fs.writeFileSync(policyPath, JSON.stringify({ write_scope: 'workspace', workspace: ws }, null, 2));

function cmd(sandboxArgs, env) {
  return {
    program: EXE,
    args: ['--policy', policyPath, '--', ...sandboxArgs],
    cwd: ws,
    env: env ?? { PATH: process.env.PATH || '' },
    backend: 'windows-restricted-token',
    enforcement: 'partial',
    pidTreeCleanup: 'pid-tree',
  };
}

(async () => {
  console.log('=== exit 分类缺口探针 ===\n');

  // ① 命令自己失败
  const r1 = await execConfined(cmd([nodeExe, '-e', 'process.exit(7)']), {});
  console.log('[①] 命令退出码 7');
  console.log('    exitCode=', r1.exitCode);
  console.log('    ★ 结果里有 class 字段吗 =', 'class' in r1);

  // ② 写工作区外 → 沙箱拒绝（应该是 126）
  const r2 = await execConfined(
    cmd([nodeExe, '-e', `require('fs').writeFileSync(${JSON.stringify(path.join(tmp, 'out.txt'))}, 'x')`, '']),
    {},
  );
  console.log('\n[②] 写工作区外（应被沙箱拒绝）');
  console.log('    exitCode=', r2.exitCode);
  const stdout = r2.stdout;
  console.log('    stdout(截断)=', JSON.stringify(stdout.slice(0, 200)));
  console.log('    ★ 结果里有 class 字段吗 =', 'class' in r2);

  // ③ 沙箱自己失败（policy 非法）
  const badPolicy = path.join(tmp, 'bad.json');
  fs.writeFileSync(badPolicy, JSON.stringify({ write_scope: 'fs', workspace: ws }, null, 2));
  const r3 = await execConfined(
    {
      program: EXE,
      args: ['--policy', badPolicy, '--', nodeExe, '-e', 'console.log(1)'],
      cwd: ws,
      env: { PATH: process.env.PATH || '' },
      backend: 'windows-restricted-token',
      enforcement: 'partial',
      pidTreeCleanup: 'pid-tree',
    },
    {},
  );
  console.log('\n[③] 沙箱自身失败（write_scope=fs）');
  console.log('    exitCode=', r3.exitCode);
  console.log('    ★ 结果里有 class 字段吗 =', 'class' in r3);

  console.log('\n=== 判读 ===');
  console.log('若三条都是 false → ExecResult 没有 class，调用方必须自己判 → 接 exit-classify');

  fs.rmSync(tmp, { recursive: true, force: true });
})();
