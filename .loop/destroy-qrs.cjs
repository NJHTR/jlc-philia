#!/usr/bin/env node
/** 破坏验证：沙箱 exe 的配额强制（§17 第 33 步）。 */

const { execFileSync } = require('child_process');
const fs = require('fs');

const SRC = 'sandbox/src/main.rs';
const BAK = '.loop/qrs.bak';

function sh(cmd, args, cwd) {
  try {
    const out = execFileSync(cmd, args, { encoding: 'utf8', stdio: 'pipe', cwd });
    return { code: 0, out };
  } catch (e) {
    return { code: e.status === undefined ? 1 : e.status, out: (e.stdout || '') + (e.stderr || '') };
  }
}

function buildAndTest() {
  const b = sh('cargo', ['build', '--release', '--bin', 'jlc-sandbox'], 'sandbox');
  if (b.code !== 0) return { built: false, failed: [], err: b.out.slice(0, 400) };
  const t = sh('node', ['--test', 'local/dist/test/sandbox-quota-e2e.test.js']);
  const failed = [];
  for (const line of t.out.split('\n')) {
    const m = /^not ok \d+ - (.+)$/.exec(line.trim());
    if (m) failed.push(m[1]);
  }
  return { built: true, failed, err: '' };
}

const breaks = [
  {
    /*
     * 〔为什么这样写〕
     * Rust 里没有 Date.now()。用「把两个 Option 都置 None」表达
     * "永远不装配额" —— 类型合法、行为错。
     */
    name: '① 根本装配额（两个 Option 都置 None）',
    from: '        let want_processes = policy.max_processes;',
    to: '        let want_processes: Option<u32> = None;\n        let _ = policy.max_processes;',
  },
  {
    name: '② max_processes=0 被放行（语义歧义不报）',
    from: '            if n == 0 {',
    to: '            if n == 0 && false {',
  },
  {
    name: '③ 不设 ACTIVE_PROCESS（只设 memory）',
    from: '                flags |= JOB_OBJECT_LIMIT_ACTIVE_PROCESS.0;',
    to: '                // 破坏：不设',
  },
  {
    name: '④ 不 Assign 到 Job（配额装了但没生效）',
    from: '        if let Err(e) = AssignProcessToJobObject(job, process) {',
    to: '        if let Err(e) = (Ok::<(), windows::core::Error>(())) {',
  },
  {
    name: '⑤ 不打"配额已装"的 note（无法区分装没装）',
    from: '        eprintln!("jlc-sandbox-note: 配额已装 —— {desc}");',
    to: '        eprintln!("jlc-sandbox-note: 配额处理完成");',
  },
];

console.log('=== 破坏验证：沙箱 exe 配额 ===\n');

fs.copyFileSync(SRC, BAK);
const base = buildAndTest();
if (!base.built) {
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

  let r = { built: false, failed: [], err: '' };
  try {
    fs.writeFileSync(SRC, broken, 'utf8');
    r = buildAndTest();
  } finally {
    fs.writeFileSync(SRC, original, 'utf8');
  }

  if (!r.built) {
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
console.log(`\n还原后：编译=${restored.built} 失败=${restored.failed.length}（期望 0）`);

console.log('\n================ 汇总 ================');
for (const s of summary) {
  console.log(`${s.caught > 0 ? '✓' : '✗'} ${String(s.caught).padStart(2)} 条  ${s.name}`);
}

const ok = allCaught && restored.built && restored.failed.length === 0;
console.log(`\n${ok ? '破坏验证通过（每条都被抓到，且已还原干净）' : '破坏验证未通过'}`);
process.exit(ok ? 0 : 1);
