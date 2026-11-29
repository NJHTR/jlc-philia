/**
 * 环境变量策略测试（§17 第 5 步，验收 8）。
 *
 * 核心威胁（不是假想）：
 *   agent 跑 `env` → 打印 ANTHROPIC_AUTH_TOKEN → speak 发到会话
 * 本机 ~/.claude/settings.json 里就有明文 token。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  CORE_ENV_KEEP,
  compilePatterns,
  DEFAULT_ENV_EXCLUDE,
  DEFAULT_ENV_POLICY,
  auditEnvLeaks,
  buildEnv,
  describeEnv,
  matchesEnvPattern,
  type EnvPolicy,
} from '../src/env-policy.js';

/** 造一份"包含各种凭证"的假环境。 */
function dangerousEnv(): Record<string, string> {
  return {
    PATH: 'C:\\Windows',
    SYSTEMROOT: 'C:\\Windows',
    COMSPEC: 'C:\\Windows\\system32\\cmd.exe',
    TEMP: 'C:\\Temp',
    ANTHROPIC_AUTH_TOKEN: 'sk-secret-1',
    DEEPSEEK_API_KEY: 'sk-secret-2',
    OPENAI_API_KEY: 'sk-secret-3',
    AWS_ACCESS_KEY_ID: 'AKIA-secret',
    AZURE_CLIENT_SECRET: 'azure-secret',
    GITHUB_TOKEN: 'ghp-secret',
    DB_PASSWORD: 'pw',
    MY_PRIVATE_DATA: 'x',
    SESSION_ID: 'sess',
    HARMLESS_VAR: 'ok',
  };
}

// ══════════════════════════════════════════════════
// ★★ 验收 8：不含密钥
// ══════════════════════════════════════════════════

test('★★ 验收 8：默认策略下 API key 全部被排除', () => {
  const r = buildEnv(dangerousEnv(), DEFAULT_ENV_POLICY);

  for (const name of [
    'ANTHROPIC_AUTH_TOKEN',
    'DEEPSEEK_API_KEY',
    'OPENAI_API_KEY',
    'AWS_ACCESS_KEY_ID',
    'AZURE_CLIENT_SECRET',
    'GITHUB_TOKEN',
    'DB_PASSWORD',
    'MY_PRIVATE_DATA',
    'SESSION_ID',
  ]) {
    assert.equal(r.env[name], undefined, `${name} 必须被排除`);
  }
});

test('★★ 排除的变量值绝不出现在结果里', () => {
  const r = buildEnv(dangerousEnv(), DEFAULT_ENV_POLICY);
  const all = JSON.stringify(r);
  assert.ok(!all.includes('sk-secret-1'), '凭证值不能出现在结果对象里');
  assert.ok(!all.includes('AKIA-secret'), '凭证值不能出现在结果对象里');
});

test('★★ core 模式下，不在白名单的"无害变量"也被排除', () => {
  /*
   * 〔这是 core 的语义〕只保留白名单里的。
   * 我一开始断言 HARMLESS_VAR 被保留 —— 那是**测试前提错**：
   * 无害与否不是标准，**在白名单里与否**才是。
   * 白名单策略的代价就是"有用的非标准变量也被排除"，
   * 换来的是"不需要逐条判断哪个是凭证"。
   */
  const r = buildEnv(dangerousEnv(), DEFAULT_ENV_POLICY);
  assert.equal(r.env['PATH'], 'C:\\Windows', '白名单里的保留');
  assert.equal(r.env['HARMLESS_VAR'], undefined, '不在白名单 → 排除');
});

test('★★ all 模式下无害变量才被保留', () => {
  const r = buildEnv(dangerousEnv(), { inherit: 'all', set: {}, exclude: DEFAULT_ENV_EXCLUDE });
  assert.equal(r.env['HARMLESS_VAR'], 'ok', 'all 模式不按白名单过滤');
  assert.equal(r.env['ANTHROPIC_AUTH_TOKEN'], undefined, '但 exclude 仍生效');
});

test('★★ AWS_ 前缀整族排除（不是逐条列举）', () => {
  const r = buildEnv(
    { PATH: 'x', AWS_ACCESS_KEY_ID: 'a', AWS_REGION: 'us-east-1', AWS_SESSION_TOKEN: 's' },
    DEFAULT_ENV_POLICY,
  );
  assert.equal(r.env['AWS_ACCESS_KEY_ID'], undefined);
  assert.equal(r.env['AWS_SESSION_TOKEN'], undefined);
  /*
   * 〔注意〕AWS_REGION 也被排除了 —— 因为 `^AWS_` 整族排除。
   * 这是刻意的：区分"凭证前缀"与"无关前缀"需要在规则里逐条列举，
   * 而漏掉一条的代价是泄漏。宁可多排除。
   */
  assert.equal(r.env['AWS_REGION'], undefined);
});

// ══════════════════════════════════════════════════
// ★ core 白名单
// ══════════════════════════════════════════════════

test('★★ core 模式只保留白名单里的', () => {
  const r = buildEnv({ PATH: 'a', RANDOM_THING: 'b', SYSTEMROOT: 'c' }, DEFAULT_ENV_POLICY);
  assert.equal(r.env['PATH'], 'a');
  assert.equal(r.env['SYSTEMROOT'], 'c');
  assert.equal(r.env['RANDOM_THING'], undefined);
});

test('★★ core 匹配大小写不敏感（Windows 里 Path 和 PATH 是同一个）', () => {
  /*
   * 〔为什么这条重要〕Windows 环境变量名不区分大小写。
   * 实际环境里可能叫 `Path` 而不是 `PATH`。
   * 如果白名单用区分大小写的比较，`Path` 会被漏掉 → 命令找不到 exe。
   */
  const r = buildEnv({ Path: 'C:\\Windows', SystemRoot: 'C:\\Windows' }, DEFAULT_ENV_POLICY);
  assert.equal(r.env['Path'], 'C:\\Windows');
  assert.equal(r.env['SystemRoot'], 'C:\\Windows');
});

test('★ 白名单里的 PATH 一定被保留（否则命令跑不起来）', () => {
  assert.ok(CORE_ENV_KEEP.includes('PATH'));
});

test('★ 白名单里有 Windows 必需变量', () => {
  for (const v of ['SYSTEMROOT', 'COMSPEC', 'PATHEXT']) {
    assert.ok(CORE_ENV_KEEP.includes(v), `${v} 必须在白名单里`);
  }
});

// ══════════════════════════════════════════════════
// ★★ 顺序：exclude 在 inherit 之后
// ══════════════════════════════════════════════════

test('★★ exclude 能排除白名单里的变量（顺序：inherit 后应用）', () => {
  /*
   * 〔这是顺序的关键测试〕
   * 如果 exclude 在 inherit 之前应用，白名单会把变量加回来 ——
   * 于是"白名单里有个名叫 TOKEN 的变量"就漏了。
   */
  const policy: EnvPolicy = { inherit: 'core', set: {}, exclude: ['(?<x>)'] }; // 占位，下面换
  void policy;

  const r = buildEnv(
    { PATH: 'a', TEMP: 'b' },
    { inherit: 'core', set: {}, exclude: ['^TEMP$'] },
  );
  assert.equal(r.env['PATH'], 'a');
  assert.equal(r.env['TEMP'], undefined, 'exclude 必须能排除白名单内的变量');
});

test('★★ exclude 在 all 模式下也生效（唯一防线）', () => {
  /*
   * inherit='all' 时白名单不起作用 —— 只有 exclude 在挡。
   * 如果 exclude 也失效，就是全泄漏。
   */
  const r = buildEnv(dangerousEnv(), { inherit: 'all', set: {}, exclude: DEFAULT_ENV_EXCLUDE });
  assert.equal(r.env['ANTHROPIC_AUTH_TOKEN'], undefined);
  assert.equal(r.env['HARMLESS_VAR'], 'ok');
});

test('★★ inherit=none 时什么都不继承', () => {
  const r = buildEnv({ PATH: 'a', HARMLESS: 'b' }, { inherit: 'none', set: {}, exclude: [] });
  assert.deepEqual(r.env, {});
});

// ══════════════════════════════════════════════════
// ★★ set 不受过滤影响
// ══════════════════════════════════════════════════

test('★★ set 的值即使名字命中 exclude 也会被加上', () => {
  /*
   * 〔为什么〕set 是调用方**明确要求**注入的。
   * 如果它也被 exclude 拦掉，"我想给命令一个 NODE_OPTIONS"会因为
   * 名字里有敏感词而被误杀。显式 > 隐式。
   */
  const r = buildEnv(
    {},
    { inherit: 'core', set: { MY_TOKEN_OPT: 'v' }, exclude: ['token'] },
  );
  assert.equal(r.env['MY_TOKEN_OPT'], 'v');
});

test('★ inherit=none + set 是唯一来源', () => {
  const r = buildEnv(
    { PATH: 'a' },
    { inherit: 'none', set: { PATH: '/override', EXTRA: 'x' }, exclude: [] },
  );
  assert.deepEqual(r.env, { PATH: '/override', EXTRA: 'x' });
});

// ══════════════════════════════════════════════════
// includeOnly
// ══════════════════════════════════════════════════

test('★ includeOnly 再收一层', () => {
  const r = buildEnv(
    { PATH: 'a', TEMP: 'b', OTHER: 'c' },
    { inherit: 'all', set: {}, exclude: [], includeOnly: ['^(PATH|TEMP)$'] },
  );
  assert.equal(r.env['PATH'], 'a');
  assert.equal(r.env['TEMP'], 'b');
  assert.equal(r.env['OTHER'], undefined);
});

// ══════════════════════════════════════════════════
// 正则编译
// ══════════════════════════════════════════════════

test('★★ 非法正则抛错（不静默跳过）', () => {
  /*
   * 〔为什么必须抛错〕静默跳过 = "排除规则写错了但没人发现"。
   * 那是安全漏洞的温床。
   */
  assert.throws(() => compilePatterns(['(?i)key']), /不是合法正则/);
});

test('★★ 默认排除规则全部能被编译（PCRE 的 (?i) 会被 JS 拒绝）', () => {
  /*
   * 〔这条测试的意义〕
   * 设计文档初稿把规则写成 '(?i)key' —— PCRE 语法，JS 不支持。
   * 照抄会导致整个策略在第一条就抛错。
   * 这条测试直接钉住"默认规则必须可编译"。
   */
  assert.doesNotThrow(() => compilePatterns(DEFAULT_ENV_EXCLUDE));
});

test('★ 编译后的规则不区分大小写', () => {
  const re = compilePatterns(['token']);
  assert.ok(matchesEnvPattern('TOKEN', re));
  assert.ok(matchesEnvPattern('Token', re));
  assert.ok(matchesEnvPattern('token', re));
});

// ══════════════════════════════════════════════════
// 诊断输出
// ══════════════════════════════════════════════════

test('★★ describeEnv 不输出值（只输出名字）', () => {
  const r = buildEnv(dangerousEnv(), DEFAULT_ENV_POLICY);
  const d = describeEnv(r);
  assert.ok(!d.includes('sk-secret-1'), '摘要里不能出现凭证值');
  assert.match(d, /保留 \d+ 个环境变量/);
});

test('★★ excluded 只记录名字，绝不含值（日志不能泄漏）', () => {
  /*
   * 〔为什么这条必须强〕
   * 破坏验证把 excluded.push(name) 改成 excluded.push(name + '=' + value)
   * 时，原本的弱断言没抓到 —— 那是**真测试缺口**。
   *
   * 这里逐个检查：
   *   ① 每一项都不含 '='（不是 NAME=value 形态）
   *   ② 每一项都不含任何凭证值
   *   ③ 整个 excluded 的 JSON 里没有任何 'sk-' 前缀
   */
  const dangerous = dangerousEnv();
  const r = buildEnv(dangerous, DEFAULT_ENV_POLICY);

  for (const item of r.excluded) {
    assert.ok(!item.includes('='), `excluded 项不能是 NAME=value 形态：${item}`);
  }

  const joined = JSON.stringify(r.excluded);
  for (const secret of ['sk-secret-1', 'sk-secret-2', 'AKIA-secret', 'azure-secret', 'ghp-secret']) {
    assert.ok(!joined.includes(secret), `excluded 里出现了凭证值：${secret}`);
  }
  assert.ok(!/sk-/.test(joined), '不能出现 sk- 前缀');
});

test('★ excluded 里出现的是变量名（大写标识符形态）', () => {
  const r = buildEnv(dangerousEnv(), DEFAULT_ENV_POLICY);
  for (const item of r.excluded) {
    assert.match(item, /^[A-Za-z_][A-Za-z0-9_]*$/, `不是合法变量名：${item}`);
  }
});

// ══════════════════════════════════════════════════
// auditEnvLeaks（配置自检）
// ══════════════════════════════════════════════════

test('★ audit 在默认策略下报告 0 个泄漏', () => {
  const leaks = auditEnvLeaks(dangerousEnv(), DEFAULT_ENV_POLICY);
  assert.deepEqual(leaks, []);
});

test('★★ audit 能发现配歪的 exclude（必须在 all 模式下测）', () => {
  /*
   * 〔为什么必须用 all〕
   * core 模式下第一道防线是**白名单** —— ANTHROPIC_AUTH_TOKEN
   * 根本进不了初选，所以 exclude 空不空都看不到它。
   * 我一开始用 core 测，得到 0 泄漏，误以为 audit 有问题 ——
   * 是**测试前提错**。
   *
   * exclude 是 all 模式下**唯一**的防线，所以那里才能测出它失效。
   */
  const leaks = auditEnvLeaks(dangerousEnv(), { inherit: 'all', set: {}, exclude: [] });
  assert.ok(leaks.length > 0, '空 exclude 必须报出泄漏');
  assert.ok(leaks.includes('ANTHROPIC_AUTH_TOKEN'));
});

test('★ audit 在 all + 默认 exclude 下报 0 泄漏', () => {
  const leaks = auditEnvLeaks(dangerousEnv(), {
    inherit: 'all',
    set: {},
    exclude: DEFAULT_ENV_EXCLUDE,
  });
  assert.deepEqual(leaks, []);
});

test('★ audit 自己不会把值带出来', () => {
  const leaks = auditEnvLeaks(dangerousEnv(), { inherit: 'all', set: {}, exclude: [] });
  assert.ok(leaks.length > 0);
  assert.ok(!JSON.stringify(leaks).includes('sk-secret'));
});

// ══════════════════════════════════════════════════
// 空值处理
// ══════════════════════════════════════════════════

test('★ parent 里的 undefined 被跳过', () => {
  const r = buildEnv({ PATH: 'a', MISSING: undefined }, DEFAULT_ENV_POLICY);
  assert.equal(r.env['MISSING'], undefined);
  assert.equal(r.env['PATH'], 'a');
});

test('★ 空字符串值被保留（不是 undefined）', () => {
  const r = buildEnv({ PATH: '', HARMLESS: '' }, DEFAULT_ENV_POLICY);
  assert.equal(r.env['PATH'], '');
});
