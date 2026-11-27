/**
 * 压缩的测试。
 *
 * **每条测试对应文档里的一条硬要求**（不是我想测什么就测什么）：
 *
 *   体系 §5.8 四条推论
 *     ① 压缩必须记 shadowedSeqs
 *     ② 压缩只在视图上生效（原文不动）
 *     ③ 压缩前必须 flush
 *     ④ compaction/start 无 end = 可检测的遗留锁
 *
 *   运行时 §5.4 三条硬要求
 *     1 原文不动
 *     2 先 flush 再压缩
 *     3 shadowedSeqs 是列表不是区间
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { appendMessage, readMessages } from '../src/message.js';
import { createConversation } from '../src/conversation.js';
import {
  compact,
  readCompactionEvents,
  deriveState,
  deriveSurface,
  readShadowed,
  shouldCompact,
  renderForSummary,
} from '../src/compaction.js';

async function withConv(
  fn: (ctx: { root: string; conv: string }) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'jlc-compact-'));
  try {
    await createConversation(root, 'c-1', [
      { actorId: 'u-1', kind: 'human', role: 'owner' },
    ]);
    await fn({ root, conv: 'c-1' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function seed(root: string, conv: string, count: number): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    await appendMessage(root, conv, {
      actorId: 'u-1',
      kind: 'text',
      text: `第 ${i + 1} 条消息，内容若干`,
    });
  }
}

// ══════════════════════════════════════════════════
// 硬要求 1：原文不动
// ══════════════════════════════════════════════════

test('硬要求1：压缩后 messages.ndjson 一条不少（原文不动）', async () => {
  await withConv(async ({ root, conv }) => {
    await seed(root, conv, 12);
    const before = (await readMessages(root, conv)).messages;
    assert.equal(before.length, 12);

    await compact(root, conv, {
      shadowedSeqs: before.slice(0, 8).map((m) => m.seq),
      summary: '前 8 条在讨论部署',
      provider: 'deepseek',
      model: 'deepseek-flash',
    });

    const after = (await readMessages(root, conv)).messages;
    assert.equal(after.length, 12, '压缩不应该删除任何消息');
    assert.deepEqual(
      after.map((m) => m.seq),
      before.map((m) => m.seq),
      'seq 也不该变',
    );
  });
});

// ══════════════════════════════════════════════════
// 硬要求 2：先 flush 再压缩
// ══════════════════════════════════════════════════

test('硬要求2：遮蔽不存在的 seq 时拒绝（原文必须先落盘）', async () => {
  await withConv(async ({ root, conv }) => {
    await seed(root, conv, 3);

    await assert.rejects(
      () =>
        compact(root, conv, {
          shadowedSeqs: [1, 2, 999], // 999 不存在
          summary: 'x',
          provider: 'deepseek',
          model: 'm',
        }),
      /不存在（未落盘？）：999/,
    );
  });
});

test('硬要求2：拒绝时不写入任何压缩事件（不会留下半个摘要）', async () => {
  await withConv(async ({ root, conv }) => {
    await seed(root, conv, 3);

    await assert.rejects(() =>
      compact(root, conv, {
        shadowedSeqs: [1, 999],
        summary: 'x',
        provider: 'd',
        model: 'm',
      }),
    );

    const events = await readCompactionEvents(root, conv);
    assert.deepEqual(events, [], '拒绝时不该留下 start 事件');
  });
});

// ══════════════════════════════════════════════════
// 硬要求 3：shadowedSeqs 是列表不是区间
// ══════════════════════════════════════════════════

test('硬要求3：shadowedSeqs 是不连续的列表，原样保存', async () => {
  await withConv(async ({ root, conv }) => {
    await seed(root, conv, 10);

    // 刻意不连续：遮蔽 1-3 和 7，保留 4-6（因为它们重要）
    const result = await compact(root, conv, {
      shadowedSeqs: [1, 2, 3, 7],
      summary: '不连续遮蔽',
      provider: 'deepseek',
      model: 'deepseek-flash',
    });

    assert.deepEqual(result.summary.shadowedSeqs, [1, 2, 3, 7]);
    const state = deriveState(await readCompactionEvents(root, conv));
    assert.deepEqual(state.shadowedSeqs, [1, 2, 3, 7], '不连续也要原样保留');
  });
});

test('硬要求3：shadowedSeqs 保持升序（输入乱序也归一）', async () => {
  await withConv(async ({ root, conv }) => {
    await seed(root, conv, 10);
    const r = await compact(root, conv, {
      shadowedSeqs: [7, 1, 3],
      summary: 'x',
      provider: 'd',
      model: 'm',
    });
    assert.deepEqual(r.summary.shadowedSeqs, [1, 3, 7]);
  });
});

// ══════════════════════════════════════════════════
// 推论 ②：压缩只在视图上生效
// ══════════════════════════════════════════════════

test('推论2：deriveSurface 排除了被遮蔽的消息，但日志里仍在', async () => {
  await withConv(async ({ root, conv }) => {
    await seed(root, conv, 12);

    await compact(root, conv, {
      shadowedSeqs: [1, 2, 3, 4, 5],
      summary: '前 5 条摘要',
      provider: 'd',
      model: 'm',
    });

    const surface = await deriveSurface(root, conv);
    assert.equal(surface.summary, '前 5 条摘要');
    assert.equal(surface.visible.length, 7, '视图里只剩 7 条');
    assert.deepEqual(
      surface.visible.map((m) => m.seq),
      [6, 7, 8, 9, 10, 11, 12],
    );
    assert.deepEqual(surface.shadowedSeqs, [1, 2, 3, 4, 5]);

    // 真相里还是 12 条
    assert.equal((await readMessages(root, conv)).messages.length, 12);
  });
});

test('推论2：未压缩时 surface 没有摘要、全部可见', async () => {
  await withConv(async ({ root, conv }) => {
    await seed(root, conv, 4);
    const s = await deriveSurface(root, conv);
    assert.equal(s.summary, null);
    assert.equal(s.visible.length, 4);
    assert.deepEqual(s.shadowedSeqs, []);
  });
});

// ══════════════════════════════════════════════════
// 推论 ①：必须记 shadowedSeqs（地址表）
// ══════════════════════════════════════════════════

test('推论1：摘要事件里必须带 shadowedSeqs 与 token 数', async () => {
  await withConv(async ({ root, conv }) => {
    await seed(root, conv, 12);
    const r = await compact(root, conv, {
      shadowedSeqs: [1, 2, 3],
      summary: '摘要内容',
      provider: 'deepseek',
      model: 'deepseek-flash',
    });

    assert.deepEqual(r.summary.shadowedSeqs, [1, 2, 3]);
    assert.ok(r.summary.shadowedTokenCount > 0, '应记录被遮蔽的 token 数');
    assert.equal(r.summary.provider, 'deepseek');
    assert.equal(r.summary.model, 'deepseek-flash');
    assert.ok(r.summary.createdAt, '应记录时间');
  });
});

// ══════════════════════════════════════════════════
// 推论 ④：start 无 end = 可检测的遗留锁
// ══════════════════════════════════════════════════

test('推论4：正常压缩后不留下未完成的 start', async () => {
  await withConv(async ({ root, conv }) => {
    await seed(root, conv, 12);
    await compact(root, conv, {
      shadowedSeqs: [1, 2],
      summary: 'x',
      provider: 'd',
      model: 'm',
    });

    const state = deriveState(await readCompactionEvents(root, conv));
    assert.equal(state.unresolvedStart, null, '正常完成后不该有遗留锁');
  });
});

test('推论4：只有 start 没有 end 时，能检测出"上次压缩崩了"', async () => {
  await withConv(async ({ root, conv }) => {
    await seed(root, conv, 12);
    const path = join(
      process.env.TEMP ?? '/tmp',
      'x',
    );
    void path;

    // 手动造一个"崩在半路"的事件流：只有 start
    const { writeFileAtomic } = await import('../src/fsx.js');
    const { conversationDir } = await import('../src/paths.js');
    await writeFileAtomic(
      join(conversationDir(root, conv), 'compaction.ndjson'),
      `${JSON.stringify({
        kind: 'compaction/start',
        at: '2026-01-01T00:00:00Z',
        startSeq: 1,
        endSeq: 5,
      })}\n`,
    );

    const state = deriveState(await readCompactionEvents(root, conv));
    assert.notEqual(state.unresolvedStart, null, '应检测到未完成的压缩');
    assert.equal(state.unresolvedStart?.startSeq, 1);
  });
});

// ══════════════════════════════════════════════════
// 回读工具（运行时 §5.4）
// ══════════════════════════════════════════════════

test('回读：按 seq 取回被遮蔽的原文', async () => {
  await withConv(async ({ root, conv }) => {
    await seed(root, conv, 12);
    await compact(root, conv, {
      shadowedSeqs: [1, 2, 3],
      summary: '摘要',
      provider: 'd',
      model: 'm',
    });

    const r = await readShadowed(root, conv, [2, 3]);
    assert.equal(r.found.length, 2);
    assert.deepEqual(r.found.map((m) => m.seq), [2, 3]);
    assert.match(r.found[0]?.text ?? '', /第 2 条消息/);
    assert.deepEqual(r.missing, []);
  });
});

test('回读：不存在的 seq 归到 missing，不抛错', async () => {
  await withConv(async ({ root, conv }) => {
    await seed(root, conv, 3);
    const r = await readShadowed(root, conv, [1, 999]);
    assert.deepEqual(r.found.map((m) => m.seq), [1]);
    assert.deepEqual(r.missing, [999]);
  });
});

test('回读：未压缩的消息也能读（它读的是真相不是视图）', async () => {
  await withConv(async ({ root, conv }) => {
    await seed(root, conv, 5);
    // 没有压缩过
    const r = await readShadowed(root, conv, [1, 5]);
    assert.equal(r.found.length, 2, '回读读的是 messages.ndjson，不依赖是否被遮蔽');
  });
});

// ══════════════════════════════════════════════════
// 触发条件（运行时 §5.4）
// ══════════════════════════════════════════════════

test('触发：历史太短不压缩（即使压力高）', () => {
  assert.equal(
    shouldCompact({ estimatedTokens: 100_000, windowTokens: 1000, visibleCount: 5 }),
    null,
    '5 条消息不值得压缩',
  );
});

test('触发：压力 > 窗口 × 0.75', () => {
  assert.equal(
    shouldCompact({ estimatedTokens: 8000, windowTokens: 10_000, visibleCount: 20 }),
    'PRESSURE',
  );
  assert.equal(
    shouldCompact({ estimatedTokens: 7000, windowTokens: 10_000, visibleCount: 20 }),
    null,
    '刚好 70% 不该触发',
  );
});

test('触发：溢出优先级高于压力', () => {
  assert.equal(
    shouldCompact({
      estimatedTokens: 100,
      windowTokens: 10_000,
      visibleCount: 20,
      overflowed: true,
    }),
    'OVERFLOW',
    '溢出比压力更紧急',
  );
});

test('触发：空闲且历史长则主动压缩', () => {
  assert.equal(
    shouldCompact({ estimatedTokens: 100, windowTokens: 10_000, visibleCount: 20, idle: true }),
    'IDLE',
  );
});

// ══════════════════════════════════════════════════
// 多次压缩
// ══════════════════════════════════════════════════

test('多次压缩：遮蔽集合累积，摘要取最近一次', async () => {
  await withConv(async ({ root, conv }) => {
    await seed(root, conv, 20);

    await compact(root, conv, {
      shadowedSeqs: [1, 2, 3],
      summary: '第一次',
      provider: 'd',
      model: 'm',
    });
    await compact(root, conv, {
      shadowedSeqs: [4, 5],
      summary: '第二次',
      provider: 'd',
      model: 'm',
    });

    const state = deriveState(await readCompactionEvents(root, conv));
    assert.deepEqual(state.shadowedSeqs, [1, 2, 3, 4, 5], '两次遮蔽应合并');
    assert.equal(state.summary?.summary, '第二次', '摘要取最近一次');
    assert.equal(state.allSummaries.length, 2, '历史摘要都保留');
  });
});

test('renderForSummary 把消息渲染成摘要原料', () => {
  const text = renderForSummary([
    { seq: 1, actorId: 'u-1', text: '你好' },
    { seq: 2, actorId: 'a-1', text: '在' },
  ]);
  assert.match(text, /^1 u-1: 你好$/m);
  assert.match(text, /^2 a-1: 在$/m);
});
