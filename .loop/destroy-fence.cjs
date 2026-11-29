#!/usr/bin/env node
/**
 * 破坏验证：文件围栏（§17 第 4 步，验收 18）。
 *
 * 遵守教训：每条破坏后立刻还原（try/finally）。
 * 并且**先确认破坏真的生效**（锚点存在、文本真的变了）——
 * 上一轮我插了个注释当破坏，元素一个没少，白白浪费一轮。
 */

const { execFileSync } = require('child_process');
const fs = require('fs');

const SRC = 'local/src/file-fence.ts';
const BAK = '.loop/fence.bak';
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
  const t = sh('node', ['--test', 'local/dist/test/file-fence.test.js']);
  const failed = [];
  for (const line of t.out.split('\n')) {
    const m = /^not ok \d+ - (.+)$/.exec(line.trim());
    if (m) failed.push(m[1]);
  }
  return { compiled: true, failed, err: '' };
}

const breaks = [
  {
    /*
     * 〔不能用字面 false〕TS 会据此把分支内的变量推断成 never，
     * 导致编译失败（破坏无效）。用一个运行时值为 false 的形参表达式：
     * `useRealpath` 本身是 boolean，改成 `useRealpath && false`
     * 虽然仍是 false，但类型上不会收窄到 never —— 实测更稳的写法是
     * 反转语义：把 realpath 调用改成"直接跳过"。
     */
    name: '① 跳过 realpath 兜底（符号链接逃逸）',
    from: '        if (useRealpath) {',
    to: '        if (useRealpath && resolve(raw) === undefined) {',
  },
  {
    name: '② rename 只检查目标不检查源',
    from: `        targets.unshift(req.from);`,
    to: `        void req.from;`,
  },
  {
    name: '③ rename 缺 from 时放行（而不是拒绝）',
    from: `          return { kind: 'deny', reason: 'absolute-path-escape' };`,
    to: `          return { kind: 'allow', normalized: resolve(req.target) };`,
  },
  {
    name: '④ 不共享 DEFAULT_DENY_WRITE（只用额外 deny）',
    from: `        const denyPatterns = [...DEFAULT_DENY_WRITE, ...extraDeny];`,
    to: `        const denyPatterns = [...extraDeny];`,
  },
  {
    name: '⑤ read-only 模式不拒绝写',
    from: `      if (policy.mode === 'read-only') {
        return { kind: 'deny', reason: 'read-only-mode' };
      }`,
    to: `      if (policy.mode === 'read-only' && false) {
        return { kind: 'deny', reason: 'read-only-mode' };
      }`,
  },
  {
    /*
     * 〔为什么这条要打两层〕
     * 只把"可写根为空 → 放行"改掉，代码继续往下走，
     * isUnderWritableRoot(normalized, []) 仍然返回 false → 仍拒绝。
     * 所以必须同时让包含检查失效，才能真正测到"策略矛盾被当成不限制"。
     */
    name: '⑥ 可写根为空时放行（同时打两层）',
    edits: [
      {
        from: `        return { kind: 'deny', reason: 'outside-writable-root' };
      }

      // ── rename 要检查两个路径（源 + 目标）`,
        to: `        return { kind: 'allow', normalized: resolve(req.target) };
      }

      // ── rename 要检查两个路径（源 + 目标）`,
      },
      {
        from: `        if (!isUnderWritableRoot(normalized, roots)) {
          return { kind: 'deny', reason: 'outside-writable-root' };
        }`,
        to: `        if (false as boolean) {
          return { kind: 'deny', reason: 'outside-writable-root' };
        }`,
      },
    ],
  },
  {
    /*
     * 〔为什么这条要打两层〕
     * 包含检查在代码里出现两次：realpath 之后一次、词法之后一次。
     * 只去掉一处，另一处仍然拦住 → 抓不到。
     */
    name: '⑦ 两处包含检查都失效',
    edits: [
      {
        from: `            if (!isUnderWritableRoot(real, roots)) {
              return { kind: 'deny', reason: 'outside-writable-root' };
            }`,
        to: `            if (false as boolean) {
              return { kind: 'deny', reason: 'outside-writable-root' };
            }`,
      },
      {
        from: `        if (!isUnderWritableRoot(normalized, roots)) {
          return { kind: 'deny', reason: 'outside-writable-root' };
        }`,
        to: `        if (false as boolean) {
          return { kind: 'deny', reason: 'outside-writable-root' };
        }`,
      },
    ],
  },
  {
    name: '⑧ 工作区根本身不拒绝',
    from: `        if (rel === '') {`,
    to: `        if (rel === '' && false) {`,
  },
  {
    name: '⑨ fencePolicyOf 不合并 agent 的 deny',
    from: `  const denyWrite = [...(workspace.denyWrite ?? []), ...(agent?.denyWrite ?? [])];`,
    to: `  const denyWrite = [...(workspace.denyWrite ?? [])];`,
  },
];

console.log('=== 破坏验证：文件围栏 ===\n');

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
    for (const m of missing) console.log('      缺: ' + m.from.trim().slice(0, 70));
    allCaught = false;
    summary.push({ name: b.name, caught: -1 });
    continue;
  }

  let broken = original;
  for (const e of edits) broken = broken.replace(e.from, e.to);
  /*
   * 〔先确认破坏真的改变了文本〕
   * 上一轮我"插注释当破坏"，数组元素没少，破坏形同无效 ——
   * 白白浪费一轮。这里加一道自检。
   */
  if (broken === original) {
    console.log('  ✗ 破坏后文本未变化 —— 破坏无效');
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
