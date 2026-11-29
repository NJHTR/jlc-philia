#!/usr/bin/env node
/**
 * 探针：沙箱内跑的命令能否看到 API key？
 *
 * env-policy.ts（第 5 步，27 条测试）已写好，但 execConfined 没调用它。
 * 本探针用**真实环境**验证后果。
 */

const { execConfined } = require('../local/dist/src/sandbox-exec.js');
const os = require('os');
const path = require('path');

function cmdOf(code) {
  return {
    program: process.execPath,
    args: ['-e', code],
    cwd: process.cwd(),
    env: { ...process.env },
    backend: 'none',
    enforcement: 'partial',
    pidTreeCleanup: 'pid-tree',
  };
}

(async () => {
  console.log('=== env 裁剪缺口探针 ===\n');

  // ① 看当前环境里有哪些"像凭证"的变量
  const suspicious = Object.keys(process.env).filter((k) =>
    /key|token|secret|password|credential|auth/i.test(k),
  );
  console.log('[①] 当前 shell 环境里像凭证的变量:');
  if (suspicious.length === 0) {
    console.log('    （无 —— 这台机器上恰好没有）');
  } else {
    for (const k of suspicious) {
      console.log(`    ${k} = (长度 ${String(process.env[k] ?? '').length})`);
    }
  }

  // ② 沙箱内的命令能看到这些变量吗
  const code =
    `const ks = Object.keys(process.env).filter(k => /key|token|secret|password|credential|auth/i.test(k));` +
    `console.log(JSON.stringify(ks));`;
  const r = await execConfined(cmdOf(code), {});
  console.log('\n[②] 沙箱内命令看到的凭证变量名:');
  console.log('    exit=', r.exitCode, ' out=', r.stdout.trim());

  // ③ 注入一个假凭证，看它是否泄漏到沙箱内
  const injected = {
    ...process.env,
    ANT_API_TOKEN: 'sk-probe-1234567890abcdef',
    DB_PASSWORD: 'hunter2',
  };
  const cmd2 = {
    ...cmdOf(code),
    env: injected,
  };
  const r2 = await execConfined(cmd2, {});
  console.log('\n[③] 注入假凭证后，沙箱内看到的:');
  console.log('    out=', r2.stdout.trim());

  // ④ 更直接：命令能否读到假凭证的**值**
  const code2 = `console.log(String(process.env.ANT_API_TOKEN ?? 'NOT-VISIBLE'));`;
  const r3 = await execConfined({ ...cmdOf(code2), env: injected }, {});
  console.log('\n[④] 沙箱内能读到 ANT_API_TOKEN 的值吗:');
  console.log('    out=', r3.stdout.trim());
  console.log('    ★ 泄漏 =', r3.stdout.trim() === 'sk-probe-1234567890abcdef');

  console.log('\n=== 判读 ===');
  console.log('若 ④ 泄漏 = true → 缺口真实存在，必须接 env-policy');
})();
