#!/usr/bin/env node
/**
 * ★ 容量探针：writeFileAtomic 的并发上限（§12.1.1）。
 *
 * ══════════════════════════════════════════════════
 * 为什么这不是测试套件的一部分
 * ══════════════════════════════════════════════════
 *
 * 这个探针断言"高并发下**全部**成功" —— 那是**容量指标**。
 *
 * 放进共享测试套件里会得到一个**永远不稳定**的测试：
 * 全量跑时几百个测试并行 → CPU/IO 被抢 → 偶发失败。
 *
 * **正确划分**：
 *   · 测试套件 → 正确性（内容完整、无残留、失败路径正确）
 *   · 本探针   → 容量（N 个并发能否全成功）
 *
 * ══════════════════════════════════════════════════
 * 实测基线（本机，空载）
 * ══════════════════════════════════════════════════
 *
 *   N=100 / 200 / 400 / 800 → 5/5 轮全部成功
 *   N=1600 → 仍大量失败（平台上限）
 *
 * 裸 rename 首次成功率恒 ~75%（与 N 无关）—— 平台行为。
 *
 * 用法：node .loop/verify-race-capacity.cjs [N]
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { writeFileAtomic } = require('../local/dist/src/fsx.js');
const { rename } = require('node:fs/promises');

const N = Number(process.argv[2] ?? 800);
const ROUNDS = 5;

let pass = 0;
let fail = 0;
const check = (name, ok, detail) => {
  if (ok) {
    console.log('  ✓ ' + name);
    pass += 1;
  } else {
    console.log('  ✗ ' + name + (detail ? ' — ' + detail : ''));
    fail += 1;
  }
};

(async () => {
  console.log('=== writeFileAtomic 容量探针 ===\n');
  console.log(`N = ${N}，轮次 = ${ROUNDS}\n`);

  /* ── ① 平台事实：裸 rename 首次成功率 ── */
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-'));
    const target = path.join(dir, 't.txt');
    fs.writeFileSync(target, 'init');
    const srcs = [];
    for (let i = 0; i < 200; i += 1) {
      const s = path.join(dir, `s${i}`);
      fs.writeFileSync(s, `v${i}`);
      srcs.push(s);
    }
    let ok = 0;
    let eperm = 0;
    await Promise.all(
      srcs.map(async (s) => {
        try {
          await rename(s, target);
          ok += 1;
        } catch (e) {
          if (e && e.code === 'EPERM') eperm += 1;
        }
      }),
    );
    console.log('[平台事实] 裸 rename 200 并发同一目标');
    console.log(`  首次成功 ${ok}/200，EPERM ${eperm}`);
    check('裸 rename 会出现 EPERM（这是重试存在的理由）', eperm > 0);
    fs.rmSync(dir, { recursive: true, force: true });
  }

  /* ── ② writeFileAtomic 的容量 ── */
  let bad = 0;
  let minOk = N;
  for (let r = 0; r < ROUNDS; r += 1) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-'));
    const target = path.join(dir, 'race.txt');
    const results = await Promise.allSettled(
      Array.from({ length: N }, (_, i) => writeFileAtomic(target, `v${i}`)),
    );
    const rejected = results.filter((x) => x.status === 'rejected');
    const okCount = N - rejected.length;
    if (okCount < minOk) minOk = okCount;
    if (rejected.length > 0) bad += 1;
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log(`\n[容量] writeFileAtomic ${N} 并发同一目标`);
  console.log(`  ${ROUNDS} 轮中 ${bad} 轮有失败；最少成功数 ${minOk}/${N}`);
  check(`${N} 并发全部成功（${ROUNDS} 轮）`, bad === 0, `${bad} 轮有失败`);

  console.log('\n================ 汇总 ================');
  console.log(`  通过 ${pass} / 失败 ${fail}`);
  console.log('\n〔说明〕');
  console.log('  这是**容量探针**，不是测试套件的一部分。');
  console.log('  它断言"高并发全成功"—— 那是容量指标，受机器负载影响。');
  console.log('  测试套件里保留的是**正确性**断言（内容完整、无残留、失败路径）。');

  process.exit(fail === 0 ? 0 : 1);
})();
