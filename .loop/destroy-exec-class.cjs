#!/usr/bin/env node
/** 破坏验证：execConfined 的退出码分类（§17 第 19 步）。 */

const { execFileSync } = require('child_process');
const fs = require('fs');

const SRC = 'local/src/sandbox-exec.ts';
const BAK = '.loop/exec-class.bak';
const TSC = 'node_modules/typescript/bin/tsc';

function sh(cmd, args) {
  try {
    const out = execFileSync(cmd, args, { encoding: 'utf8', stdio: 'pipe', timeout: 600000 });
    return { code: 0, out };
  } catch (e) {
    return { code: e.status === undefined ? 1 : e.status, out: (e.stdout || '') + (e.stderr || '') };
  }
}

function buildAndTest() {
  const c = sh('node', [TSC, '-p', 'local/tsconfig.json']);
  if (c.code !== 0) return { compiled: false, failed: [], err: c.out.slice(0, 300) };
  const t = sh('node', ['--test', 'local/dist/test/sandbox-exec-class.test.js']);
  const failed = [];
  for (const line of t.out.split('\n')) {
    const m = /^not ok \d+ - (.+)$/.exec(line.trim());
    if (m) failed.push(m[1]);
  }
  return { compiled: true, failed, err: '' };
}

const breaks = [
  {
    name: '① 不调用 classify（class 恒为 succeeded）',
    from: '      const cls = classify({ exitCode, stderr: err.text, timedOut, aborted });',
    to: "      const cls = { class: 'succeeded' as const, exitCode, basis: 'exit-code' as const };",
  },
  {
    /*
     * 〔为什么这条要打两层〕
     * 当前代码有两道保护：
     *     if (line.startsWith(NOTE)) continue;      ← 第一道
     *     if (line.startsWith(PREFIX)) return true; ← 第二道
     * 只改第二道时 note 行已被第一道跳过 → 行为不变 → 抓不到。
     *
     * 必须同时去掉 continue 并放宽前缀，才能复现"note 被当故障"。
     */
    name: '② 故障前缀与 note 前缀混淆（本步修的真 bug 回归）',
    src: 'local/src/exit-classify.ts',
    edits: [
      {
        from: '    if (line.startsWith(SANDBOX_STDERR_NOTE_PREFIX)) continue;',
        to: '    // 破坏：去掉 note 排除',
      },
      {
        from: '    if (line.startsWith(SANDBOX_STDERR_PREFIX)) return true;',
        to: "    if (line.startsWith('jlc-sandbox')) return true;",
      },
    ],
  },
  /*
   * 〔删掉的 ③：不传 timedOut/aborted〕
   * classify 的实现里**根本没读这两个字段**（它只看 exitCode 与 stderr）。
   * 所以传不传行为一样 → 不可观测。按诚实原则删掉。
   */
  {
    name: '④ hint 恒为空',
    from: '      const hint = recoveryHint(cls.class, cmd.mode);',
    to: "      const hint = '';\n      void recoveryHint;",
  },
  {
    name: '⑤ hint 不带模式名',
    from: '      const hint = recoveryHint(cls.class, cmd.mode);',
    to: "      const hint = recoveryHint(cls.class, '');",
  },
];

console.log('=== 破坏验证：退出码分类 ===\n');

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
  /*
   * 〔支持跨文件破坏〕b.src 缺省是主文件。
   * 备份与还原都针对那个文件。
   */
  const targetSrc = b.src ?? SRC;
  const targetBak = b.src === undefined ? BAK : `${BAK}.${b.src.replace(/[\\/]/g, '_')}`;
  if (b.src !== undefined) fs.copyFileSync(targetSrc, targetBak);

  const original = fs.readFileSync(targetBak, 'utf8');
  console.log(`\n${b.name}`);

  /*
   * 〔支持 edits[]〕一处逻辑有多层保护时要打穿全部。
   */
  const edits2 = b.edits || [{ from: b.from, to: b.to }];
  const missing2 = edits2.filter((e) => !original.includes(e.from));
  if (missing2.length > 0) {
    console.log('  ✗ 锚点不匹配 —— 先怀疑脚本');
    for (const m of missing2) console.log('      缺: ' + m.from.trim().slice(0, 60));
    allCaught = false;
    summary.push({ name: b.name, caught: -1 });
    continue;
  }
  let broken = original;
  for (const e of edits2) broken = broken.replace(e.from, e.to);
  if (broken === original) {
    console.log('  ✗ 破坏后文本未变 —— 破坏无效');
    allCaught = false;
    summary.push({ name: b.name, caught: -1 });
    continue;
  }

  let r = { compiled: false, failed: [], err: '' };
  try {
    fs.writeFileSync(targetSrc, broken, 'utf8');
    r = buildAndTest();
  } finally {
    fs.writeFileSync(targetSrc, original, 'utf8');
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
