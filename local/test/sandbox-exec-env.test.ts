/**
 * execConfined 的环境变量裁剪测试（§17 第 18 步）。
 *
 * 实测证明的缺口：接 env-policy 之前，
 * 注入的 ANT_API_TOKEN 会被沙箱内命令**原样读到**。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { execConfined, type ExecOptions } from '../src/sandbox-exec.js';
import type { ConfinedCommand } from '../src/sandbox-seam.js';
import { DEFAULT_ENV_POLICY } from '../src/env-policy.js';

const TEST_TIMEOUT = 20_000;

function cmdOf(code: string, env: Record<string, string>): ConfinedCommand {
  return {
    program: process.execPath,
    args: ['-e', code],
    cwd: process.cwd(),
    env,
    backend: 'none',
    enforcement: 'partial',
    pidTreeCleanup: 'pid-tree',
    mode: 'workspace-write',
  };
}

/** 跑一段代码，返回 stdout。 */
async function run(code: string, env: Record<string, string>, opts: ExecOptions = {}): Promise<string> {
  const r = await execConfined(cmdOf(code, env), opts);
  return r.stdout.trim();
}

/** 基础环境：确保命令能跑起来（PATH 等必需变量）。 */
function baseEnv(): Record<string, string> {
  return {
    PATH: process.env['PATH'] ?? '',
    SYSTEMROOT: process.env['SYSTEMROOT'] ?? '',
    TEMP: process.env['TEMP'] ?? '',
  };
}

// ══════════════════════════════════════════════════
// ★★★ 核心：凭证不再泄漏
// ══════════════════════════════════════════════════

test('★★★ 注入的 API key 不会被沙箱内命令读到', { timeout: TEST_TIMEOUT }, async () => {
  /*
   * 〔修复前实测〕
   * ANT_API_TOKEN = sk-probe-1234567890abcdef
   * → 沙箱内 console.log(process.env.ANT_API_TOKEN)
   * → 输出 "sk-probe-1234567890abcdef"
   *
   * 本机 ~/.claude/settings.json 里就有真 token —— 这是真实威胁。
   */
  const env = { ...baseEnv(), ANT_API_TOKEN: 'sk-probe-1234567890abcdef' };
  const out = await run('console.log(String(process.env.ANT_API_TOKEN ?? "NOT-VISIBLE"))', env);
  assert.equal(out, 'NOT-VISIBLE');
});

test('★★★ 注入的 DB_PASSWORD 也不会泄漏', { timeout: TEST_TIMEOUT }, async () => {
  const env = { ...baseEnv(), DB_PASSWORD: 'hunter2' };
  const out = await run('console.log(String(process.env.DB_PASSWORD ?? "NOT-VISIBLE"))', env);
  assert.equal(out, 'NOT-VISIBLE');
});

test('★★★ 凭证变量名在 env 输出里也看不到', { timeout: TEST_TIMEOUT }, async () => {
  /*
   * 〔为什么这条也要测〕值看不到但名字看得到，也会泄漏"这里有凭证"这个事实。
   * 攻击者据此可以针对性去别处找。
   */
  const env = {
    ...baseEnv(),
    ANT_API_TOKEN: 'sk-x',
    AWS_SECRET_ACCESS_KEY: 'y',
    GITHUB_TOKEN: 'z',
  };
  const code =
    'const ks = Object.keys(process.env).filter(k => /key|token|secret|password|credential|auth/i.test(k));' +
    'console.log(JSON.stringify(ks));';
  const out = await run(code, env);
  assert.equal(out, '[]');
});

// ══════════════════════════════════════════════════
// ★★ 必需的变量仍保留（命令能跑）
// ══════════════════════════════════════════════════

test('★★ PATH 被保留（否则命令跑不起来）', { timeout: TEST_TIMEOUT }, async () => {
  const env = { ...baseEnv() };
  const out = await run('console.log(process.env.PATH !== undefined ? "YES" : "NO")', env);
  assert.equal(out, 'YES');
});

test('★★ core 白名单外的普通变量也被排除', { timeout: TEST_TIMEOUT }, async () => {
  /*
   * 〔这是 core 模式的语义〕只保留白名单里的。
   * MY_RANDOM_VAR 不在白名单 → 排除。
   *
   * 代价是"有用的非标准变量也被排除"，换来"不需要逐条判断哪个是凭证"。
   */
  const env = { ...baseEnv(), MY_RANDOM_VAR: 'hello' };
  const out = await run('console.log(String(process.env.MY_RANDOM_VAR ?? "GONE"))', env);
  assert.equal(out, 'GONE');
});

// ══════════════════════════════════════════════════
// ★★ set 显式注入不受过滤
// ══════════════════════════════════════════════════

test('★★ set 里的变量能进沙箱', { timeout: TEST_TIMEOUT }, async () => {
  /*
   * 〔为什么〕set 是调用方**明确要求**注入的值。
   * 若它也被 exclude 拦掉，"我想给命令一个特定变量"就做不到。
   */
  const env = { ...baseEnv() };
  const out = await run('console.log(String(process.env.MY_SET_VAR ?? "MISSING"))', env, {
    envPolicy: {
      inherit: 'core',
      set: { MY_SET_VAR: 'injected' },
      exclude: DEFAULT_ENV_POLICY.exclude,
    },
  });
  assert.equal(out, 'injected');
});

test('★★ set 的值即使名字命中 exclude 也能进', { timeout: TEST_TIMEOUT }, async () => {
  /*
   * 〔为什么〕显式 > 隐式。名字里有 "token" 不该误杀调用方明确要给的值。
   */
  const env = { ...baseEnv() };
  const out = await run('console.log(String(process.env.MY_TOKEN_OPT ?? "MISSING"))', env, {
    envPolicy: {
      inherit: 'core',
      set: { MY_TOKEN_OPT: 'ok' },
      exclude: DEFAULT_ENV_POLICY.exclude,
    },
  });
  assert.equal(out, 'ok');
});

// ══════════════════════════════════════════════════
// ★★ 自定义策略
// ══════════════════════════════════════════════════

test('★★★ inherit=none 时我们传的变量只剩 set —— 但系统仍会注入若干', { timeout: TEST_TIMEOUT }, async () => {
  /*
   * 〔实测：为什么会多出变量〕
   * inherit=none 后子进程仍看到：
   *   HOMEDRIVE HOMEPATH LOGONSERVER ONLY PATH SYSTEMDRIVE
   *   SYSTEMROOT TEMP USERDOMAIN USERNAME USERPROFILE WINDIR
   *
   * 那些**不是我们传的** —— Windows 在进程创建时由系统填充：
   *   · SYSTEMROOT / WINDIR / SYSTEMDRIVE / TEMP / PATH ← CSRSS / 登录会话
   *   · HOMEDRIVE / HOMEPATH / LOGONSERVER / USERNAME / USERDOMAIN /
   *     USERPROFILE ← 登录令牌的会话信息
   *
   * 〔这是设计约束，不是缺陷〕
   * 我们能控制的是**传什么**，不能控制**系统补什么**。
   * 好在这 12 个都是无害的路径/身份变量，不含凭证。
   *
   * 〔断言什么〕
   *   · ONLY（我们 set 的）必须在
   *   · **不能**出现任何凭证形态的变量名
   */
  const env = { PATH: process.env['PATH'] ?? '', LEAK_API_KEY: 'should-not-appear' };
  const out = await run(
    'console.log(JSON.stringify(Object.keys(process.env).sort()))',
    env,
    { envPolicy: { inherit: 'none', set: { ONLY: '1' }, exclude: [] } },
  );
  const keys = JSON.parse(out) as string[];
  assert.ok(keys.includes('ONLY'), 'set 的变量必须在');
  assert.ok(
    !keys.some((k) => /key|token|secret|password|credential/i.test(k)),
    '不能出现凭证形态的变量名：' + keys.join(', '),
  );
});

test('★★★ exclude TEMP 对系统注入的 TEMP 无效（Windows 会补回来）', { timeout: TEST_TIMEOUT }, async () => {
  /*
   * 〔实测：这条一开始我以为会 GONE，结果是实际路径〕
   * exclude 掉 TEMP 后，子进程仍然有 TEMP —— 因为 Windows
   * 在进程创建时自动补上 TEMP/TMP。
   *
   * 〔这是设计约束〕
   * 我们能控制传什么，不能控制系统补什么。
   *
   * 〔但 exclude 对凭证有效〕—— 见 ★★★ 的三条测试，
   * 凭证不是系统注入的，所以拦得住。
   *
   * 〔这条测试的价值〕它把"exclude 的边界在哪"写成了可执行的断言，
   * 而不是留一句模糊的注释。
   */
  const env = { ...baseEnv() };
  const out = await run('console.log(String(process.env.TEMP ?? "GONE"))', env, {
    envPolicy: { inherit: 'core', set: {}, exclude: ['^TEMP$'] },
  });
  assert.notEqual(out, 'GONE', 'Windows 会补回 TEMP —— 这是已知约束');
});

// ══════════════════════════════════════════════════
// ★ 默认策略就是裁剪（不传 opts 也生效）
// ══════════════════════════════════════════════════

test('★★★ 不传 envPolicy 时也用默认裁剪（不是全继承）', { timeout: TEST_TIMEOUT }, async () => {
  /*
   * 〔这条钉住"默认安全"〕
   * 若默认是全继承，那么"忘了传 policy"就变成裸奔 —— 最糟的默认。
   */
  const env = { ...baseEnv(), SOME_API_KEY: 'leaked' };
  const out = await run('console.log(String(process.env.SOME_API_KEY ?? "NOT-VISIBLE"))', env);
  assert.equal(out, 'NOT-VISIBLE');
});
