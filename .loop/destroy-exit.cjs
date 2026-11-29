#!/usr/bin/env node
/**
 * 破坏验证：三路退出码判定（§17 第 6 步）。
 *
 * 遵守教训：
 *   · 每条破坏后立刻还原（try/finally）
 *   · 破坏必须能编译
 *   · 破坏要真的生效（改动后文本必须变化）
 *   · 一处逻辑有多层保护时打穿全部
 */

const { execFileSync } = require('child_process');
const fs = require('fs');

const SRC = 'local/src/exit-classify.ts';
const BAK = '.loop/exit.bak';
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
  const t = sh('node', ['--test', 'local/dist/test/exit-classify.test.js']);
  const failed = [];
  for (const line of t.out.split('\n')) {
    const m = /^not ok \d+ - (.+)$/.exec(line.trim());
    if (m) failed.push(m[1]);
  }
  return { compiled: true, failed, err: '' };
}

const breaks = [
  {
    name: '① 125 被归成 command-failed（验收 21 失效）',
    from: `  if (exitCode === EXIT_SANDBOX_FAILED) {
    return { class: 'sandbox-failed', exitCode, basis: 'exit-code' };
  }`,
    to: `  if (exitCode === EXIT_SANDBOX_FAILED) {
    return { class: 'command-failed', exitCode, basis: 'exit-code' };
  }`,
  },
  {
    name: '② 126 被归成 sandbox-failed',
    from: `  if (exitCode === EXIT_SANDBOX_DENIED) {
    return { class: 'denied', exitCode, basis: 'exit-code' };
  }`,
    to: `  if (exitCode === EXIT_SANDBOX_DENIED) {
    return { class: 'sandbox-failed', exitCode, basis: 'exit-code' };
  }`,
  },
  {
    name: '③ 改用 stderr 关键词猜（验收 20 失效）',
    /*
     * 模拟 codex 的做法：看输出里有没有 "denied" / "sandbox" 之类词。
     * 这正是验收 20 要禁止的。
     */
    from: `  // ③ 沙箱内部失败标记（stderr 前缀）
  if (hasSandboxPrefix(stderr)) {
    return { class: 'sandbox-failed', exitCode, basis: 'stderr-prefix' };
  }`,
    to: `  // 破坏：改用关键词猜（codex 的做法）
  if (/access denied|operation not permitted|sandbox/i.test(stderr)) {
    return { class: 'denied', exitCode, basis: 'stderr-prefix' };
  }`,
  },
  {
    name: '④ exitCode=null 归成 command-failed',
    from: `    return { class: 'sandbox-failed', exitCode: null, basis: 'no-exit-code' };`,
    to: `    return { class: 'command-failed', exitCode: null, basis: 'no-exit-code' };`,
  },
  {
    name: '⑤ 前缀在退出码 0 之后检查（0 + 前缀被当成成功）',
    /*
     * 把前缀检查挪到 0 之后 —— 需要两处编辑：
     * 删掉原位置的检查，在 succeeded 之前插回去。
     */
    edits: [
      {
        from: `  // ③ 沙箱内部失败标记（stderr 前缀）
  if (hasSandboxPrefix(stderr)) {
    return { class: 'sandbox-failed', exitCode, basis: 'stderr-prefix' };
  }`,
        to: `  // 破坏：前缀检查挪到 0 之后`,
      },
      {
        from: `  // ⑤ 命令成功
  if (exitCode === 0) {
    return { class: 'succeeded', exitCode, basis: 'exit-code' };
  }`,
        to: `  // 破坏：成功判定在前
  if (exitCode === 0) {
    return { class: 'succeeded', exitCode, basis: 'exit-code' };
  }
  if (hasSandboxPrefix(stderr)) {
    return { class: 'sandbox-failed', exitCode, basis: 'stderr-prefix' };
  }`,
      },
    ],
  },
  {
    name: '⑥ 只看整个 stderr 是否 startsWith（漏掉多行里的前缀）',
    from: `  for (const rawLine of stderr.split('\\n')) {
    const line = rawLine.replace(/\\r$/, '');
    if (line.startsWith(SANDBOX_STDERR_PREFIX)) return true;
  }
  return false;`,
    to: `  return stderr.startsWith(SANDBOX_STDERR_PREFIX);`,
  },
  {
    /*
     * 〔为什么换了这条〕
     *
     * 原来破坏的是"去掉 \r 清理"：
     *     const line = rawLine.replace(/\r$/, '')  →  const line = rawLine;
     *
     * 但 `\r` 在**行尾**，而判定用 `startsWith`（只看行首）——
     * 行首有没有 `\r` 完全不影响匹配。**那个破坏语义上就是无效的**。
     *
     * 破坏一个无影响的细节不是有效验证。换成真正改变行为的：
     * **前缀常量拼错** → 永远匹配不到 → 沙箱失败被误判成命令失败。
     *
     * 〔顺带说明〕\r 清理在当前实现里其实是冗余的（只用 startsWith），
     * 但保留它让 hasSandboxPrefix 的语义明确（"按行处理，去掉行尾符"），
     * 将来若改成比较整行仍然正确。
     */
    name: '⑦ 前缀常量拼写错（永远匹配不到）',
    from: "export const SANDBOX_STDERR_PREFIX = 'jlc-sandbox:';",
    to: "export const SANDBOX_STDERR_PREFIX = 'jlc_sandbox:';",
  },
  {
    name: '⑧ denied 映射成 transient（重试语义错）',
    from: `    case 'denied':
      /*
       * 〔为什么是 forbidden 而不是 transient〕
       * 被拒是**策略决定**，不是暂时故障。重试同样的命令会得到同样结果；
       * 唯一的出路是升权（那是新调用）。
       */
      return 'forbidden';`,
    to: `    case 'denied':
      return 'transient';`,
  },
  {
    name: '⑨ sandbox-failed 的提示不说明"不是命令失败"',
    from: `        \`这是沙箱问题，不是命令失败]\``,
    to: `        \`这是沙箱问题]\``,
  },
  {
    name: '⑩ 退出码优先顺序反转（前缀先于退出码）',
    /*
     * 把两个退出码分支挪到前缀检查之后 —— 需要多处编辑。
     */
    edits: [
      {
        from: `  // ① 沙箱自身失败
  if (exitCode === EXIT_SANDBOX_FAILED) {
    return { class: 'sandbox-failed', exitCode, basis: 'exit-code' };
  }

  // ② 被沙箱拒绝
  if (exitCode === EXIT_SANDBOX_DENIED) {
    return { class: 'denied', exitCode, basis: 'exit-code' };
  }

`,
        to: '',
      },
      {
        from: `  // ④ 没跑起来（spawn 失败 / 被信号杀）`,
        to: `  // 破坏：退出码判定挪到前缀之后
  if (exitCode === EXIT_SANDBOX_FAILED) {
    return { class: 'sandbox-failed', exitCode, basis: 'stderr-prefix' };
  }
  if (exitCode === EXIT_SANDBOX_DENIED) {
    return { class: 'denied', exitCode, basis: 'stderr-prefix' };
  }

  // ④ 没跑起来（spawn 失败 / 被信号杀）`,
      },
    ],
  },
];

console.log('=== 破坏验证：三路退出码判定 ===\n');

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
  for (const e of edits) broken = broken.replace(e.from, e.to);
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
