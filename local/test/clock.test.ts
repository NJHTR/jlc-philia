/**
 * 时间抽象测试（A1–A6）。
 *
 * 覆盖 `docs/replication/02-rollout-state.md` 的每个采纳点：
 *   A1 TimeProvider 接口
 *   A2 clock_source 解析 + fail closed
 *   A3 ObservationClock 单调分配器
 *   A4 restore 从历史恢复水位
 *   A5 压缩时存水位（本轮只做段级，全文见 02-rollout-state）
 *   A6 facade 模式（不适用本模块）
 *
 * 关键：每个分支都要测，尤其是「时钟回拨」这个只有单调分配器能挡的场景。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  SystemClock,
  FixedClock,
  ObservationClock,
  resolveClock,
  defaultClock,
  type TimeProvider,
} from '../src/clock.js';

// ── A1 TimeProvider ───────────────────────────────

test('SystemClock 返回当前时间（不小于调用前）', () => {
  const before = Date.now();
  const t = new SystemClock().now();
  const after = Date.now();
  assert.ok(t >= before && t <= after);
});

test('SystemClock 忽略 agentId（INCONCLUSIVE I37）', () => {
  const c = new SystemClock();
  const a = c.now('agent-a');
  const b = c.now('agent-b');
  assert.ok(Math.abs(a - b) < 1000, '当前实现不区分 agent');
});

test('FixedClock 停在固定值，直到手动推进', () => {
  const c = new FixedClock(1000);
  assert.equal(c.now(), 1000);
  assert.equal(c.now(), 1000, '不推进就不变');
  c.advance(5);
  assert.equal(c.now(), 1005);
});

test('FixedClock.set 可以模拟时钟回拨', () => {
  const c = new FixedClock(1000);
  c.set(500);
  assert.equal(c.now(), 500, 'set 允许倒退 —— 这是用来测分配器的');
});

test('defaultClock 每次给新实例（不是全局可变单例）', () => {
  const a = defaultClock();
  const b = defaultClock();
  assert.notEqual(a, b);
});

// ── A2 fail closed ────────────────────────────────

test('resolveClock system 返回系统时钟', () => {
  const c = resolveClock('system');
  assert.ok(c instanceof SystemClock);
});

test('resolveClock external 给了外部时钟就返回它', () => {
  const ext = new FixedClock(42);
  assert.equal(resolveClock('external', ext), ext);
});

test('★ external 没给时钟：抛错，不降级（fail closed）', () => {
  assert.throws(
    () => resolveClock('external'),
    /fail closed/,
    '静默降级会把配置错误变成隐藏的行为差异',
  );
});

test('★ fixed 没给时钟：抛错，不降级', () => {
  assert.throws(() => resolveClock('fixed'), /fail closed/);
});

test('resolveClock fixed 给了就返回它', () => {
  const fx = new FixedClock(7);
  assert.equal(resolveClock('fixed', undefined, fx), fx);
});

test('三种来源都能解析（空分支显式测）', () => {
  assert.ok(resolveClock('system'));
  assert.ok(resolveClock('external', new FixedClock(0)));
  assert.ok(resolveClock('fixed', undefined, new FixedClock(0)));
});

// ── A3 单调分配器 ─────────────────────────────────

test('ObserveClock 首次分配用墙上时钟', () => {
  const obs = new ObservationClock();
  assert.equal(obs.observe(1000), 1000);
  assert.equal(obs.floorMs(), 1000);
});

test('★ 时钟回拨时仍单调：取 max(上次, 墙上)', () => {
  const obs = new ObservationClock();
  assert.equal(obs.observe(1000), 1000);
  assert.equal(obs.observe(900), 1000, '回拨不能倒退，仍是 1000');
  assert.equal(obs.observe(800), 1000);
  assert.equal(obs.observe(1100), 1100, '前进才更新');
});

test('★ 单调性在大量回拨下仍成立', () => {
  const obs = new ObservationClock();
  const walls = [500, 300, 800, 100, 900, 50, 1000, 10];
  const out = walls.map((w) => obs.observe(w));
  for (let i = 1; i < out.length; i++) {
    assert.ok(out[i]! >= out[i - 1]!, `第 ${i} 个分配值 ${out[i]} 不该小于 ${out[i - 1]}`);
  }
});

test('ObserveClock.now 走 provider', () => {
  const obs = new ObservationClock();
  const c = new FixedClock(2000);
  assert.equal(obs.now(c), 2000);
  c.set(1500);
  assert.equal(obs.now(c), 2000, 'provider 回拨，分配值不倒退');
});

test('ObserveClock.floorMs 从未分配时是 undefined', () => {
  assert.equal(new ObservationClock().floorMs(), undefined);
});

test('ObserveClock.reset 清空水位', () => {
  const obs = new ObservationClock();
  obs.observe(1000);
  obs.reset();
  assert.equal(obs.floorMs(), undefined);
  assert.equal(obs.observe(500), 500, 'reset 后可以用更早的时间');
});

// ── A4 restore ────────────────────────────────────

test('★ restore 从历史恢复水位：重启后不倒退', () => {
  const obs = new ObservationClock();
  obs.restore([100, 900, 500]);
  assert.equal(obs.floorMs(), 900, '取历史最大值');

  /* 重启后墙上时钟回拨到 300，分配值必须仍是 >= 900 */
  const c = new FixedClock(300);
  assert.equal(obs.now(c), 900, '不恢复水位就会分配 300，比历史还早');
});

test('restore 忽略非有限值', () => {
  const obs = new ObservationClock();
  obs.restore([NaN, Infinity, 500, -Infinity]);
  assert.equal(obs.floorMs(), 500, '只认有限值里的最大值');
});

test('restore 空数组不改变水位（空分支显式测）', () => {
  const obs = new ObservationClock();
  obs.restore([]);
  assert.equal(obs.floorMs(), undefined);
});

test('restore 后仍能继续前进', () => {
  const obs = new ObservationClock();
  obs.restore([1000]);
  assert.equal(obs.observe(2000), 2000);
  assert.equal(obs.floorMs(), 2000);
});

test('restore 不倒退：历史比当前水位小时不覆盖', () => {
  const obs = new ObservationClock();
  obs.observe(5000);
  obs.restore([1000]);
  assert.equal(obs.floorMs(), 5000, 'restore 也走 observe，不会倒退');
});

// ── 接口形状 ──────────────────────────────────────

test('自定义 TimeProvider 只要能 now 就行', () => {
  let n = 0;
  const custom: TimeProvider = { now: () => n++ };
  const obs = new ObservationClock();
  assert.equal(obs.now(custom), 0);
  assert.equal(obs.now(custom), 1);
});

// ── 与消息留痕衔接 ────────────────────────────────

test('★ 单调分配器保证消息 ts 可排序（模拟回拨）', async () => {
  const { appendMessage, readMessages } = await import('../src/message.js');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');

  const root = await mkdtemp(join(tmpdir(), 'jlc-clock-'));
  try {
    const { createConversation } = await import('../src/conversation.js');
    await createConversation(root, 'c1', [
      { actorId: 'u-a', kind: 'human', role: 'owner' },
    ]);

    const clock = new FixedClock(1000);
    const obs = new ObservationClock();

    await appendMessage(root, 'c1', { actorId: 'u-a', kind: 'text', text: '一' }, { clock, observationClock: obs });
    /* 模拟系统时钟回拨 */
    clock.set(400);
    await appendMessage(root, 'c1', { actorId: 'u-a', kind: 'text', text: '二' }, { clock, observationClock: obs });
    clock.set(200);
    await appendMessage(root, 'c1', { actorId: 'u-a', kind: 'text', text: '三' }, { clock, observationClock: obs });

    const { messages } = await readMessages(root, 'c1');
    const tsList = messages.map((m) => m.ts);
    /* 字典序即时间序（ISO 8601） */
    for (let i = 1; i < tsList.length; i++) {
      assert.ok(tsList[i]! >= tsList[i - 1]!, `第 ${i} 条 ts ${tsList[i]} 不该早于 ${tsList[i - 1]}`);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

/*
 * ★★★ 这个测试钉住「ts 必须来自分配的时钟」这个事实。
 *
 * 〔为什么需要它〕破坏验证发现：上一个测试只断言「ts 单调」，
 * 但退回 new Date() 用系统真实时间也单调（系统时间在这一瞬间永远递增），
 * 于是抓不到「formatTs 不用分配器」。
 *
 * 〔这个测试怎么区分〕断言 ts 的**精确值**：
 * 给 FixedClock(1000)，ts 必须恰好是 1970-01-01T00:00:01.000Z。
 * 若 formatTs 退回 new Date()，ts 会是「现在」—— 立刻不匹配。
 */
test('★ ts 精确来自给定时钟（钉住 formatTs 真的用分配器）', async () => {
  const { appendMessage, readMessages } = await import('../src/message.js');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createConversation } = await import('../src/conversation.js');

  const root = await mkdtemp(join(tmpdir(), 'jlc-clock-exact-'));
  try {
    await createConversation(root, 'c1', [{ actorId: 'u-a', kind: 'human', role: 'owner' }]);

    await appendMessage(
      root, 'c1',
      { actorId: 'u-a', kind: 'text', text: 'x' },
      { clock: new FixedClock(1000), observationClock: new ObservationClock() },
    );

    const { messages } = await readMessages(root, 'c1');
    assert.equal(
      messages[0]!.ts,
      new Date(1000).toISOString(),
      'ts 必须精确等于给定时钟的时间 —— 退回 new Date() 会得到「现在」',
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('不给时钟时仍用墙上时钟（向后兼容）', async () => {
  const { appendMessage, readMessages } = await import('../src/message.js');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createConversation } = await import('../src/conversation.js');

  const root = await mkdtemp(join(tmpdir(), 'jlc-clock2-'));
  try {
    await createConversation(root, 'c1', [{ actorId: 'u-a', kind: 'human', role: 'owner' }]);
    const before = Date.now();
    await appendMessage(root, 'c1', { actorId: 'u-a', kind: 'text', text: 'x' });
    const { messages } = await readMessages(root, 'c1');
    const t = Date.parse(messages[0]!.ts);
    assert.ok(t >= before - 1000, '没给时钟仍用系统时间');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('显式给的 draft.ts 优先于时钟（允许回溯导入）', async () => {
  const { appendMessage, readMessages } = await import('../src/message.js');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createConversation } = await import('../src/conversation.js');

  const root = await mkdtemp(join(tmpdir(), 'jlc-clock3-'));
  try {
    await createConversation(root, 'c1', [{ actorId: 'u-a', kind: 'human', role: 'owner' }]);
    const fixedTs = '2020-01-01T00:00:00.000Z';
    await appendMessage(
      root, 'c1',
      { actorId: 'u-a', kind: 'text', text: 'x', ts: fixedTs },
      { clock: new FixedClock(999999), observationClock: new ObservationClock() },
    );
    const { messages } = await readMessages(root, 'c1');
    assert.equal(messages[0]!.ts, fixedTs, 'draft.ts 最高优先');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
