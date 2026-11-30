#!/usr/bin/env node
/** 破坏验证：agent 配置的配额解析（§17 第 35 步）。 */

const { execFileSync } = require('child_process');
const fs = require('fs');

const SRC = 'local/src/agent-state.ts';
const BAK = '.loop/al.bak';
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
  const t = sh('node', ['--test', 'local/dist/test/agent-limits.test.js']);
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
     * 〔为什么 v1 编译失败〕
     * `...{ limits: undefined }` → TS2375（exactOptionalPropertyTypes 下
     * 不能显式给 undefined）。
     *
     * v2：让 parseLimits **恒返回** {} —— 配额永远解析不出来。
     * 类型合法、行为错。
     */
    name: '① parseLimits 恒返回空（配额永远丢失）',
    from: '  if (raw === undefined) return {};',
    to: '  if (raw === undefined || Date.now() < 0) return {};\n  return {};',
  },
  {
    name: '② 不校验（非法值放行）',
    from: '  const bad = validateLimits(out);',
    to: '  const bad: string | null = null;\n  void validateLimits;',
  },
  {
    /*
     * 〔为什么改成这一版 —— 记下五次尝试〕
     * v1 去掉 typeof 判断        → TS2322（v 是 unknown）
     * v2 插语句破坏 if 块        → TS1128
     * v3 同上                    → TS1128
     * v4 想整块替换但生成脚本里
     *    的反引号/模板字符串把
     *    **生成脚本自己**弄坏了（本会话第 N 次踩这个坑）
     *
     * v5：**只改一行，不碰任何注释与字符串** ——
     *     `out[key] = v` → `out[key] = 0`
     *     类型合法（0 是 number）、行为错（配额值被篡改成 0）。
     *     可观测：maxProcesses=0 → validateLimits 拒 → 整组忽略
     *     → 「合法 limits 被解析」测试挂。
     */
    name: '③ 配额值被篡改成 0（类型合法、值错）',
    from: '    out[key] = v;',
    to: '    out[key] = 0;',
  },
  {
    name: '④ 空对象也返回 limits（undefined 变 {}）',
    from: '  return Object.keys(out).length > 0 ? { limits: out } : {};',
    to: '  return { limits: out };',
  },
  {
    name: '⑥ 非法配置抛错（agent 起不来）',
    from: '    process.stderr.write(`jlc: agent 配置的 limits 非法（${bad}），整组已忽略\\n`);\n    return {};',
    to: '    throw new Error(`非法：${bad}`);',
  },
];

console.log('=== 破坏验证：agent 配额解析 ===\n');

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
