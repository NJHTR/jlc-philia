#!/usr/bin/env node
/**
 * 破坏验证：第 14 步 PID 树清理（§8.1.7 的 ⑱⑲）。
 *
 * 遵守全部教训：
 *   · 每条破坏后立刻还原（try/finally）
 *   · 破坏必须能编译（不用 if (false)，不引用不存在的枚举值）
 *   · 破坏必须真的改变行为
 *   · 一处逻辑有多层保护时打穿全部
 */

const { execFileSync } = require('child_process');
const fs = require('fs');

const SRC = 'sandbox/src/main.rs';
const BAK = '.loop/main-pt.bak';
const EXE = 'sandbox/target/release/jlc-sandbox.exe';

function sh(cmd, args, opts) {
  try {
    const out = execFileSync(cmd, args, {
      encoding: 'utf8', stdio: 'pipe', timeout: 600000, ...(opts || {}),
    });
    return { code: 0, out };
  } catch (e) {
    return { code: e.status === undefined ? 1 : e.status, out: (e.stdout || '') + (e.stderr || '') };
  }
}

/** 编译 + 跑 verify-sandbox2，返回失败断言名。 */
function buildAndTest() {
  const b = sh('cargo', ['build', '--release', '--bin', 'jlc-sandbox'], { cwd: 'sandbox' });
  if (b.code !== 0) return { compiled: false, failed: [], err: b.out.slice(-400) };
  const t = sh('node', ['.loop/verify-sandbox2.cjs']);
  const failed = [];
  for (const line of t.out.split('\n')) {
    const m = /^✗ (.+?)(?:\s+→.*)?$/.exec(line.trim());
    if (m) failed.push(m[1]);
  }
  return { compiled: true, failed, err: '' };
}

const breaks = [
  {
    name: '⑱ 去掉 IsProcessInJob 探测（假装有 Job 保护）',
    from: [
      '    let job_nested = is_in_external_job();',
      '    if job_nested {',
    ].join('\n'),
    to: [
      '    let job_nested = false;',
      '    if job_nested {',
    ].join('\n'),
  },
  {
    name: '⑲ 去掉 PID 树兜底（后台进程残留）',
    from: [
      '        let command_pid = pi.dwProcessId;',
      '        let killed = kill_pid_tree(command_pid);',
      '        if killed > 0 {',
      '            eprintln!("jlc-sandbox: 清理了 {killed} 个残留进程（PID 树兜底）");',
      '        }',
    ].join('\n'),
    to: [
      '        let command_pid = pi.dwProcessId;',
      '        let killed = 0usize;',
      '        let _ = command_pid;',
      '        if killed > 0 {',
      '            eprintln!("jlc-sandbox: 清理了 {killed} 个残留进程（PID 树兜底）");',
      '        }',
    ].join('\n'),
  },
  /*
   * 〔删掉的 ⑳㉑㉒ —— 为什么它们不可观测〕
   *
   * ⑳ 只杀子孙不杀 root：root 是命令进程，WaitForSingleObject 已经等到它退出，
   *    所以"杀不杀 root"没有可观测差别。真正的残留是不受 Wait 约束的孙进程。
   *
   * ㉑ 杀顺序反了：测试里只有一个孙进程，没有"父重建子"场景，顺序看不出差别。
   *
   * ㉒ 不跳过自己：descendants_of(root) 不含 root，chain 里的 root 是命令进程
   *    而非沙箱自己，所以 pid == std::process::id() 永远不成立 ——
   *    那条保护是防御性冗余，不是可观测行为。
   *
   * 〔为什么不伪造〕伪造一条"抓到"的记录比删掉更糟。
   */
  {
    /*
     * ㉓ 在命令**退出之前**就清理 PID 树（会打断命令）。
     * 这是真正可观测的：若在 Wait 之前杀，命令会被提前终止。
     */
    name: '㉓ 在命令退出前就清理（打断命令）',
    from: [
      '        WaitForSingleObject(pi.hProcess, INFINITE);',
      '        let mut code: u32 = 0;',
    ].join('\n'),
    to: [
      '        /* 破坏：先清理再等 */',
      '        let _ = kill_pid_tree(pi.dwProcessId);',
      '        WaitForSingleObject(pi.hProcess, INFINITE);',
      '        let mut code: u32 = 0;',
    ].join('\n'),
  },
  {
    /*
     * ㉔ kill_pid_tree 永远返回 0 但**仍然打日志说清理了**（stderr 撒谎）。
     * 测不到？—— 能测到：验收 40 会挂，因为进程真的没被杀。
     * 与 ⑲ 不同的是这里保留了日志行，验证"日志存在 ≠ 清理生效"。
     */
    name: '㉔ 日志照打但不真杀（日志说谎）',
    from: [
      '        let killed = kill_pid_tree(command_pid);',
      '        if killed > 0 {',
    ].join('\n'),
    to: [
      '        let killed = 1usize;',
      '        let _ = command_pid;',
      '        if killed > 0 {',
    ].join('\n'),
  },
];

console.log('=== 破坏验证：PID 树清理 ===\n');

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
    console.log('      ' + r.err.split('\n').filter((l) => l.includes('error')).slice(0, 2).join(' | '));
    allCaught = false;
    summary.push({ name: b.name, caught: -1 });
  } else if (r.failed.length === 0) {
    console.log('  ✗ 测试仍全过 —— 没抓到回归');
    allCaught = false;
    summary.push({ name: b.name, caught: 0 });
  } else {
    console.log(`  ✓ 抓到 ${r.failed.length} 条：`);
    for (const f of r.failed.slice(0, 4)) console.log('      ' + f);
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
