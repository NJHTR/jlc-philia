/**
 * 消息引用（`replyToSeq`）测试。
 *
 * 依据：协作 §13.2 的消息格式、§5.4「回复显式引用它回的那条消息」。
 *
 * **为什么校验必须严格**：引用是**因果指针**。指向不存在的消息，
 * 语义上等于"回复了一条没发生过的话"——比不引用更糟，因为读的人
 * 会以为上下文存在。所以三条非法路径都必须抛，不能静默接受。
 *
 * 三条非法路径：
 *   ① 指向未来（>= 自己的 seq）
 *   ② 指向自己（同上，但错误文案要能区分）
 *   ③ 指向不存在的 seq（< 自己但被删过 / 从没存在过）
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { appendMessage, readMessages, MessageError } from '../src/message.js';

async function withRoot(fn: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'jlc-replyto-'));
  await appendMessage(root, 'c1', { actorId: 'u-1', kind: 'text', text: '第一条' });
  await appendMessage(root, 'c1', { actorId: 'u-1', kind: 'text', text: '第二条' });
  try {
    await fn(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('引用：合法的 replyToSeq 能写入并被读回', async () => {
  await withRoot(async (root) => {
    const record = await appendMessage(root, 'c1', {
      actorId: 'a-1',
      kind: 'text',
      text: '回第一条',
      replyToSeq: 1,
    });
    assert.equal(record.seq, 3);
    assert.equal(record.replyToSeq, 1);

    const { messages } = await readMessages(root, 'c1');
    const last = messages[messages.length - 1];
    assert.equal(last?.replyToSeq, 1, '落盘后读回要保留引用');
  });
});

test('★ 引用：指向未来的 seq 必须抛（不能指向还没发生的消息）', async () => {
  await withRoot(async (root) => {
    await assert.rejects(
      appendMessage(root, 'c1', {
        actorId: 'a-1',
        kind: 'text',
        text: '指向未来',
        replyToSeq: 99,
      }),
      (e: unknown) => {
        assert.ok(e instanceof MessageError);
        assert.equal(e.code, 'INVALID_REPLY_TO');
        return true;
      },
    );
    // 关键：失败的写入不能留下半条消息
    const { messages } = await readMessages(root, 'c1');
    assert.equal(messages.length, 2, '非法引用不该落盘');
  });
});

test('★ 引用：指向自己必须抛', async () => {
  await withRoot(async (root) => {
    // 下一个 seq 会是 3，所以 replyToSeq: 3 就是指向自己
    await assert.rejects(
      appendMessage(root, 'c1', {
        actorId: 'a-1',
        kind: 'text',
        text: '指向自己',
        replyToSeq: 3,
      }),
      (e: unknown) => {
        assert.ok(e instanceof MessageError);
        assert.equal(e.code, 'INVALID_REPLY_TO');
        assert.match(e.message, /未来|自己/);
        return true;
      },
    );
  });
});

test('★ 引用：指向不存在的 seq 必须抛（模拟被删行的历史）', async () => {
  // 〔为什么这个场景要手工造〕在单文件追加模型里 seq 是连续的，
  // 正常路径下"存在过但缺失"几乎不会发生。但它**可能**发生：
  // 撕裂修复会丢掉坏行、人工清理会删行、跨机同步可能缺段。
  // 所以校验必须有，而且必须用真实场景测——不能靠一个到不了的路径假装测了。
  await withRoot(async (root) => {
    // 再写一条，让 seq 变成 3
    await appendMessage(root, 'c1', { actorId: 'u-1', kind: 'text', text: '第三条' });

    // 手工删掉第 2 行，制造"seq 2 不见了"
    const { messagesPath } = await import('../src/message.js');
    const file = messagesPath(root, 'c1');
    const { readFile, writeFile } = await import('node:fs/promises');
    const lines = (await readFile(file, 'utf8')).trimEnd().split('\n');
    await writeFile(file, lines.filter((l) => !l.includes('"seq":2')).join('\n') + '\n');

    // 现在 seq 最大是 3，但 seq 2 不存在
    const { lastSeq } = await import('../src/message.js');
    assert.equal(await lastSeq(root, 'c1'), 3, '前置条件：最大 seq 仍是 3');

    await assert.rejects(
      appendMessage(root, 'c1', {
        actorId: 'a-1',
        kind: 'text',
        text: '指向不存在的第二条',
        replyToSeq: 2,
      }),
      (e: unknown) => {
        assert.ok(e instanceof MessageError);
        assert.equal(e.code, 'INVALID_REPLY_TO');
        assert.match(e.message, /不存在/);
        return true;
      },
    );
  });
});

test('引用：replyToSeq 是 0 或负数必须抛（形状校验）', async () => {
  await withRoot(async (root) => {
    for (const bad of [0, -1, 1.5]) {
      await assert.rejects(
        appendMessage(root, 'c1', {
          actorId: 'a-1',
          kind: 'text',
          text: '坏引用',
          replyToSeq: bad,
        }),
        (e: unknown) => e instanceof MessageError && e.code === 'INVALID_REPLY_TO',
        `replyToSeq=${bad} 应被拒绝`,
      );
    }
  });
});

test('引用：不给 replyToSeq 时字段不存在（不是 null）', async () => {
  await withRoot(async (root) => {
    const { messages } = await readMessages(root, 'c1');
    for (const m of messages) {
      assert.equal(m.replyToSeq, undefined, '没引用就不该有这个字段');
    }
  });
});

test('引用：burst 的多条消息各自可以有自己的引用', async () => {
  await withRoot(async (root) => {
    const a = await appendMessage(root, 'c1', {
      actorId: 'a-1',
      kind: 'burst',
      burstId: 'b1',
      text: '碎片一',
      replyToSeq: 1,
    });
    const b = await appendMessage(root, 'c1', {
      actorId: 'a-1',
      kind: 'burst',
      burstId: 'b1',
      text: '碎片二',
      replyToSeq: 2,
    });
    assert.equal(a.replyToSeq, 1);
    assert.equal(b.replyToSeq, 2, '同一次发言的不同碎片可以指向不同消息');
  });
});
