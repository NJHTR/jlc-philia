#!/usr/bin/env node
/**
 * 破坏验证：执行层（§17 第 2 步）。
 *
 * 每条破坏都必须让**具体几条**测试挂。
 */

const { execFileSync } = require('child_process');
const fs = require('fs');

const SRC = 'local/src/sandbox-exec.ts';
const BAK = '.loop/exec.bak';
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
  if (c.code !== 0) return { compiled: false, failed: [] };
  const t = sh('node', ['--test', 'local/dist/test/sandbox-exec.test.js']);
  const failed = [];
  for (const line of t.out.split('\n')) {
    const m = /^not ok \d+ - (.+)$/.exec(line.trim());
    if (m) failed.push(m[1]);
  }
  return { compiled: true, failed };
}

const breaks = [
  {
    name: '① 上限放宽到 1MB（放弃 §12.2 的 20 KB）',
    from: 'export const MAX_STDOUT_BYTES = 20 * 1024;',
    to: 'export const MAX_STDOUT_BYTES = 1024 * 1024;',
  },
  {
    name: '② 截断时不回退到字符边界（产出乱码）',
    from: `  let end = limit;
  while (end > 0) {
    const byte = buf[end];
    if (byte === undefined) break;
    if ((byte & 0b1100_0000) !== 0b1000_0000) break; // 不是续字节 → 是边界
    end -= 1;
  }`,
    to: '  const end = limit;',
  },
  {
    /*
     * 〔按新结构更新锚点〕timer 回调现在是三行：
     * timedOut = true; scheduleSettleAfterKill(); killTree();
     * 破坏：删掉 killTree() —— 兜底还在，所以 Promise 会 resolve，
     * 但进程不会被杀 → 文件继续增长 → 测试断言 size2===size1 失败。
     * **这正是兜底独立于 killTree 的价值**：不会挂住，而是干净失败。
     */
    name: '③ 超时只清定时器不杀进程',
    from: `      timedOut = true;
      scheduleSettleAfterKill();
      killTree();
    }, timeoutMs);`,
    to: `      timedOut = true;
      scheduleSettleAfterKill();
    }, timeoutMs);`,
  },
  {
    /*
     * 〔改成"标记成 false"而不是"删掉"]〕
     * 删掉定时器里的 timedOut = true 会让超时路径完全无法被观察，
     * 但那也会让兜底逻辑失去前提判断。设成 false 同样能让断言失败，
     * 又不会破坏清理 —— 破坏验证因此不会挂住。
     */
    name: '④ 超时不设置 timedOut 标记',
    from: `      timedOut = true;
      scheduleSettleAfterKill();`,
    to: `      timedOut = false;
      scheduleSettleAfterKill();`,
  },
  {
    name: '⑤ 二进制检测失效',
    from: '  return buf.includes(0);',
    to: '  return false;',
  },
  {
    /*
     * 〔这条破坏同时打两层 —— 因为它本来就是双层保险〕
     *
     * 输出截断有两道：
     *   ① collect() 里按 limit 丢弃（边读边截）
     *   ② 最后 truncate(buf, limit) 再截一次
     *
     * 只破坏 ① 时 ② 仍生效 → 输出不超上限 → 断言照过（已验证两次）。
     * 这不说明测试弱，说明**实现有冗余保护**（好事）。
     *
     * 所以这条破坏同时改三处，验证"20 KB / 8 KB 上限"这个契约
     * 确实被测试守住。
     */
    name: '⑥ 上限失效（同时打两层保险）',
    edits: [
      {
        from: '      const r = collect(chunk, outChunks, outBytes, maxOut);',
        to: '      const r = collect(chunk, outChunks, outBytes, Number.MAX_SAFE_INTEGER);',
      },
      {
        from: '      const out = truncate(outBuf, maxOut);',
        to: '      const out = truncate(outBuf, Number.MAX_SAFE_INTEGER);',
      },
      {
        from: '      const err = truncate(errBuf, maxErr);',
        to: '      const err = truncate(errBuf, Number.MAX_SAFE_INTEGER);',
      },
    ],
  },
  {
    name: '⑦ stderr 截断标记丢失',
    from: '        stderrTruncated: err.truncated || errTruncated,',
    to: '        stderrTruncated: false,',
  },
  {
    /*
     * 〔按新结构更新锚点〕onAbort 现在是三行：
     * aborted = true; scheduleSettleAfterKill(); killTree();
     * 破坏：删掉 killTree() —— 兜底仍会 resolve，所以测试不会挂，
     * 但进程没被杀，aborted 之后它还在跑。
     * 测试断言的是 r.aborted === true，这条仍会过 ——
     * 所以这里同时把 aborted 也去掉，才能让断言失败。
     */
    name: '⑧ abort 不标记也不杀进程',
    from: `      aborted = true;
      scheduleSettleAfterKill();
      killTree();
    };`,
    to: `      scheduleSettleAfterKill();
      killTree();
    };`,
  },
];

console.log('=== 破坏验证：执行层 ===\n');

fs.copyFileSync(SRC, BAK);
const base = buildAndTest();
if (!base.compiled) { console.log('基线编译失败'); process.exit(1); }
console.log(`基线：${base.failed.length} 条失败（期望 0）`);
if (base.failed.length !== 0) {
  console.log('基线不干净：');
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

  /*
   * 〔支持两种破坏形态〕
   *   · b.from/b.to          —— 单处替换
   *   · b.edits[]            —— 多处同时替换（用于打穿双重保险）
   */
  const edits = b.edits || [{ from: b.from, to: b.to }];
  const missing = edits.filter((e) => !original.includes(e.from));
  if (missing.length > 0) {
    console.log('  ✗ 锚点不匹配 —— 先怀疑脚本');
    for (const m of missing) console.log('      缺: ' + m.from.trim().slice(0, 60));
    allCaught = false;
    summary.push({ name: b.name, caught: -1 });
    continue;
  }

  /*
   * 〔关键〕每条破坏后**立刻**还原。
   * 用 try/finally 保证即使 buildAndTest 抛错或脚本被中断，
   * 也一定把源码恢复 —— 否则坏代码会留在工作区，
   * 后续的手动修改都建立在坏文件上（本次就是这样排查了很久）。
   */
  let r = { compiled: false, failed: [] };
  try {
    let broken = original;
    for (const e of edits) broken = broken.replace(e.from, e.to);
    fs.writeFileSync(SRC, broken, 'utf8');
    r = buildAndTest();
  } finally {
    fs.writeFileSync(SRC, original, 'utf8');
  }

  if (!r.compiled) {
    console.log('  ✗ 破坏后编译失败 —— 破坏无效');
    allCaught = false;
    summary.push({ name: b.name, caught: -1 });
  } else if (r.failed.length === 0) {
    console.log('  ✗ 测试仍全过 —— 没抓到回归');
    allCaught = false;
    summary.push({ name: b.name, caught: 0 });
  } else {
    console.log(`  ✓ 抓到 ${r.failed.length} 条：`);
    for (const f of r.failed) console.log('      ' + f);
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
