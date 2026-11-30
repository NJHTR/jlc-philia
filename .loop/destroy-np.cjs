#!/usr/bin/env node
/** 破坏验证：网络策略（§17 第 31 步）。 */

const { execFileSync } = require('child_process');
const fs = require('fs');

const SRC = 'local/src/network-policy.ts';
const BAK = '.loop/np.bak';
const TSC = 'node_modules/typescript/bin/tsc';

function sh(cmd, args) {
  try {
    const out = execFileSync(cmd, args, { encoding: 'utf8', stdio: 'pipe' });
    return { code: 0, out };
  } catch (e) {
    return { code: e.status === undefined ? 1 : e.status, out: (e.stdout || '') + (e.stderr || '') };
  }
}

function buildAndTest() {
  const c = sh('node', [TSC, '-p', 'local/tsconfig.json']);
  if (c.code !== 0) return { compiled: false, failed: [], err: c.out.slice(0, 300) };
  const t = sh('node', ['--test', 'local/dist/test/network-policy.test.js']);
  const failed = [];
  for (const line of t.out.split('\n')) {
    const m = /^not ok \d+ - (.+)$/.exec(line.trim());
    if (m) failed.push(m[1]);
  }
  return { compiled: true, failed, err: '' };
}

const breaks = [
  {
    name: '① 未提权也说 yes（编造强制能力）',
    from: "      return elevated ? 'unknown' : WINDOWS_WFP_UNELEVATED;",
    to: "      return 'yes';",
  },
  {
    name: '② 提权也说 yes（推断当实测）',
    from: "      return elevated ? 'unknown' : WINDOWS_WFP_UNELEVATED;",
    to: "      return 'yes';",
  },
  {
    name: '③ 未实现后端编成 yes',
    from: '      return \'unknown\';\n  }\n}',
    to: "      return 'yes';\n  }\n}",
  },
  {
    /*
     * 〔为什么改了三版〕
     * 前两版都试图让 allow-hosts 走 enforced 分支 ——
     * 但那样 TS 会收窄余下类型，后面的 `policy.kind === 'allow-hosts'`
     * 比较报 TS2367，破坏后编译失败。
     *
     * 这一版**不动控制流**，只把 allow-hosts 的 reason 换成
     * "已强制"的说法 —— 行为上仍是 unenforced，但**报告说谎**。
     * 测试断言 /E2|未实现/ 会挂。
     */
    name: '④ allow-hosts 的报告说谎（说成"已强制"）',
    from: "      ? 'allow-hosts 未实现（§16 E2），且底层 WFP 在未提权下不可用'",
    to: "      ? 'allow-hosts 已强制（按域名允许）'",
  },
  {
    name: '⑤ unknown 被当成 enforced',
    from: "  if (enforcement === 'yes') {",
    to: "  if (enforcement !== 'no') {",
  },
  {
    name: '⑥ NO_PROXY 不清空（继承的例外绕过黑洞）',
    from: "    NO_PROXY: '',\n    no_proxy: '',",
    to: '    // 破坏：不设 NO_PROXY',
  },
  {
    name: '⑦ 提示不写"不要假设网络被隔离"',
    from: '    `[sandbox: 命令仍可自由联网 —— 不要假设网络被隔离]`',
    to: '    `[sandbox: 命令仍可联网]`',
  },
  {
    name: '⑧ 黑洞用不存在的主机名（要走 DNS）',
    from: "  const blackhole = 'http://127.0.0.1:1';",
    to: "  const blackhole = 'http://no-such-host.invalid:1';",
  },
];

console.log('=== 破坏验证：网络策略 ===\n');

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

  if (!original.includes(b.from)) {
    console.log('  ✗ 锚点不匹配 —— 先怀疑脚本');
    console.log('      缺: ' + b.from.trim().slice(0, 70));
    allCaught = false;
    summary.push({ name: b.name, caught: -1 });
    continue;
  }

  const broken = original.replace(b.from, b.to);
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
    for (const f of r.failed.slice(0, 3)) console.log('      ' + f);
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
