#!/usr/bin/env node
/**
 * 破坏验证：环境变量策略（§17 第 5 步，验收 8）。
 *
 * 遵守教训：
 *   · 每条破坏后立刻还原（try/finally）
 *   · 破坏必须能编译
 *   · 一处逻辑有多层保护时，破坏要打穿全部
 */

const { execFileSync } = require('child_process');
const fs = require('fs');

const SRC = 'local/src/env-policy.ts';
const BAK = '.loop/env.bak';
const TSC = 'node_modules/typescript/bin/tsc';

function sh(cmd, args) {
  try {
    const out = execFileSync(cmd, args, { encoding: 'utf8', stdio: 'pipe' });
    return { code: 0, out };
  } catch (e) {
    return { code: e.status ?? 1, out: (e.stdout || '') + (e.stderr || '') };
  }
}

function buildAndTest() {
  const c = sh('node', [TSC, '-p', 'local/tsconfig.json']);
  if (c.code !== 0) return { compiled: false, failed: [], err: c.out.slice(0, 300) };
  const t = sh('node', ['--test', 'local/dist/test/env-policy.test.js']);
  const failed = [];
  for (const line of t.out.split('\n')) {
    const m = /^not ok \d+ - (.+)$/.exec(line.trim());
    if (m) failed.push(m[1]);
  }
  return { compiled: true, failed, err: '' };
}

const breaks = [
  {
    name: '① 默认排除清单清空（验收 8 直接失效）',
    edits: [
      {
        from: `export const DEFAULT_ENV_EXCLUDE: readonly string[] = [
  'key',
  'token',
  'secret',
  'password',
  'passwd',
  'credential',
  'auth',
  'private',
  'session',
  '^AWS_',
  '^AZURE_',
  '^GCP_',
  '^GITHUB_',
  '^GITLAB_',
];`,
        to: `export const DEFAULT_ENV_EXCLUDE: readonly string[] = [];`,
      },
    ],
  },
  {
    name: '② exclude 编译成区分大小写（漏掉大写凭证变量）',
    from: "      return new RegExp(p, 'i');",
    to: '      return new RegExp(p);',
  },
  {
    name: '③ exclude 在 inherit 之前应用（顺序错）',
    /*
     * 模拟"先 exclude 再按白名单加回来"：把 exclude 判断挪到白名单判断之前，
     * 并在白名单命中时直接 push（不再走 exclude）。
     */
    from: `      if (policy.inherit === 'core') {`,
    to: `      if (policy.inherit === 'core') {
        if (CORE_ENV_KEEP.some((k) => k.toLowerCase() === name.toLowerCase())) {
          chosen[name] = value;
          continue;
        }
      }
      if (false) {`,
  },
  {
    name: '④ core 白名单大小写敏感（Path 被漏掉 → 命令跑不起来）',
    from: '        if (!CORE_ENV_KEEP.some((k) => k.toLowerCase() === name.toLowerCase())) {',
    to: '        if (!CORE_ENV_KEEP.includes(name)) {',
  },
  {
    name: '⑤ set 也走过滤（显式注入被误杀）',
    from: `  // ── 4 set（显式，不受过滤）
  for (const [name, value] of Object.entries(policy.set)) {
    chosen[name] = value;
  }`,
    to: `  // 破坏：set 也走 exclude
  for (const [name, value] of Object.entries(policy.set)) {
    if (!matchesEnvPattern(name, excludeRes)) chosen[name] = value;
  }`,
  },
  {
    /*
     * 〔这条破坏必须全局替换，而且我前两次都错了〕
     *
     * 源码里有 **三处** `excluded.push(name);`：
     *   · 白名单不命中
     *   · exclude 命中
     *   · includeOnly 不命中
     *
     * 默认策略是 core，走的是**白名单**那一路 —— 不是 exclude 那一路。
     * 我第一次破坏的是 exclude 那一路（片段还写多了几行，只匹配一处），
     * 破坏毫无影响，测试当然抓不到。
     *
     * 现在：`all: true` + 只匹配 `excluded.push(name);` 这一句，三处全打。
     */
    name: '⑥ excluded 里带上值（日志泄漏）',
    all: true,
    from: 'excluded.push(name);',
    to: "excluded.push(name + '=' + value);",
  },
  {
    /*
     * 〔为什么换写法〕
     * 原来往 catch 开头插入 `return /(?!)x/;` —— 后面的 throw 变成
     * **不可达代码**，TS 在不可达代码里对 catch 变量 `e`（strict 下是
     * unknown）的处理更严格，报 TS18046 → **破坏后编译失败**（破坏无效）。
     *
     * 改法：直接替换整个 catch 体为"静默返回一个永不匹配的正则"，
     * 不留下不可达代码。
     */
    name: '⑦ 非法正则静默跳过（配置错误被掩盖）',
    from: `    } catch (e) {
      throw new Error(
        \`环境变量排除规则不是合法正则：\${p}（\${e instanceof Error ? e.message : String(e)}）\`,
      );
    }`,
    to: `    } catch {
      return /(?!)/;
    }`,
  },
  {
    name: '⑧ inherit=none 时仍然继承',
    from: '  if (policy.inherit !== \'none\') {',
    to: '  if (true) {',
  },
];

console.log('=== 破坏验证：环境变量策略 ===\n');

fs.copyFileSync(SRC, BAK);
const base = buildAndTest();
if (!base.compiled) {
  console.log('基线编译失败：' + base.err);
  fs.unlinkSync(BAK);
  process.exit(1);
}
console.log(`基线：${base.failed.length} 条失败（期望 0）`);
if (base.failed.length !== 0) {
  for (const f of base.failed) console.log('  ' + f);
  fs.copyFileSync(BAK, SRC);
  fs.unlinkSync(BAK);
  process.exit(1);
}

let allCaught = true;
const summary = [];

for (const b of breaks) {
  const original = fs.readFileSync(BAK, 'utf8');
  console.log(`\n${b.name}`);

  const edits = b.edits || [{ from: b.from, to: b.to }];
  const missing = edits.filter((e) => !original.includes(e.from));
  if (missing.length > 0) {
    console.log('  ✗ 锚点不匹配 —— 先怀疑脚本');
    for (const m of missing) console.log('      缺: ' + m.from.trim().slice(0, 60));
    allCaught = false;
    summary.push({ name: b.name, caught: -1 });
    continue;
  }

  let broken = original;
  for (const e of edits) {
    /*
     * 〔all 标记〕有的是要打穿**多处相同代码**（如 excluded.push 出现两次）。
     * 只替换第一处会导致破坏无效 —— 本轮实测过。
     */
    broken = b.all === true
      ? broken.split(e.from).join(e.to)
      : broken.replace(e.from, e.to);
  }
  if (broken === original) {
    console.log('  ✗ 破坏后文本未变 —— 破坏无效');
    allCaught = false;
    summary.push({ name: b.name, caught: -1 });
    continue;
  }

  let r = { compiled: false, failed: [], err: '' };
  try {
    fs.writeFileSync(SRC, broken, 'utf8');
    r = buildAndTest();
  } finally {
    fs.writeFileSync(SRC, original, 'utf8');
  }

  if (!r.compiled) {
    console.log('  ✗ 破坏后编译失败 —— 破坏无效');
    console.log('      ' + r.err.split('\n')[0]);
    allCaught = false;
    summary.push({ name: b.name, caught: -1 });
  } else if (r.failed.length === 0) {
    console.log('  ✗ 测试仍全过 —— 没抓到回归');
    allCaught = false;
    summary.push({ name: b.name, caught: 0 });
  } else {
    console.log(`  ✓ 抓到 ${r.failed.length} 条：`);
    for (const f of r.failed.slice(0, 4)) console.log('      ' + f);
    if (r.failed.length > 4) console.log(`      …还有 ${r.failed.length - 4} 条`);
    summary.push({ name: b.name, caught: r.failed.length });
  }
}

fs.unlinkSync(BAK);
const restored = buildAndTest();
console.log(`\n还原后：编译=${restored.compiled} 失败=${restored.failed.length}（期望 0）`);

console.log('\n================ 汇总 ================');
for (const s of summary) {
  console.log(`${s.caught > 0 ? '✓' : '✗'} ${String(s.caught).padStart(2)} 条  ${s.name}`);
}

const ok = allCaught && restored.compiled && restored.failed.length === 0;
console.log(`\n${ok ? '破坏验证通过（每条都被抓到，且已还原干净）' : '破坏验证未通过'}`);
process.exit(ok ? 0 : 1);
