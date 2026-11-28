import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  addAttachment,
  appendMessage,
  flushConversation,
  lastSeq,
  readMessages,
  verifyAttachment,
} from '../src/message.js';
import { ensureLayout } from '../src/paths.js';
import {
  addParticipant,
  createConversation,
  defer,
  hasHuman,
  loadCursor,
  loadMeta,
  markRead,
  settle,
} from '../src/conversation.js';

async function withHome(fn: (root: string, base: string) => Promise<void>): Promise<void> {
  const base = await mkdtemp(join(tmpdir(), 'jlc-conv-'));
  const root = join(base, 'home');
  await ensureLayout(root);
  try {
    await fn(root, base);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

test('追加消息分配递增 seq', async () => {
  await withHome(async (root) => {
    await createConversation(root, 'c1', [{ actorId: 'u1', kind: 'human', role: 'owner' }]);
    const a = await appendMessage(root, 'c1', { actorId: 'u1', kind: 'text', text: '一' });
    const b = await appendMessage(root, 'c1', { actorId: 'u1', kind: 'text', text: '二' });
    assert.equal(a.seq, 1);
    assert.equal(b.seq, 2);
    assert.equal(await lastSeq(root, 'c1'), 2);
  });
});

test('读取支持 afterSeq 与 limit', async () => {
  await withHome(async (root) => {
    await createConversation(root, 'c2', [{ actorId: 'u1', kind: 'human', role: 'owner' }]);
    for (let i = 1; i <= 5; i += 1) {
      await appendMessage(root, 'c2', { actorId: 'u1', kind: 'text', text: `m${i}` });
    }
    const after = await readMessages(root, 'c2', { afterSeq: 2 });
    assert.deepEqual(after.messages.map((m) => m.seq), [3, 4, 5]);

    const limited = await readMessages(root, 'c2', { limit: 2 });
    assert.deepEqual(limited.messages.map((m) => m.seq), [4, 5]);
  });
});

test('burst 共享 burstId', async () => {
  await withHome(async (root) => {
    await createConversation(root, 'c3', [{ actorId: 'u1', kind: 'human', role: 'owner' }]);
    await appendMessage(root, 'c3', { actorId: 'u1', kind: 'burst', burstId: 'b1', text: '这个' });
    await appendMessage(root, 'c3', { actorId: 'u1', kind: 'burst', burstId: 'b1', text: '我来' });
    const { messages } = await readMessages(root, 'c3');
    assert.equal(messages.length, 2);
    assert.equal(messages[0]?.burstId, 'b1');
    assert.equal(messages[1]?.burstId, 'b1');
  });
});

test('replyToSeq 显式引用而不是"回复最后一条"', async () => {
  await withHome(async (root) => {
    await createConversation(root, 'c4', [{ actorId: 'u1', kind: 'human', role: 'owner' }]);
    const first = await appendMessage(root, 'c4', { actorId: 'u1', kind: 'text', text: '问题' });
    await appendMessage(root, 'c4', { actorId: 'u1', kind: 'text', text: '别的消息' });
    const reply = await appendMessage(root, 'c4', {
      actorId: 'u1',
      kind: 'text',
      text: '晚点回你',
      replyToSeq: first.seq,
    });
    assert.equal(reply.replyToSeq, 1);
    assert.equal(reply.seq, 3);
  });
});

test('撕裂尾部：下一次 append 前被修复，读者不见残行', async () => {
  await withHome(async (root) => {
    await createConversation(root, 'c5', [{ actorId: 'u1', kind: 'human', role: 'owner' }]);
    await appendMessage(root, 'c5', { actorId: 'u1', kind: 'text', text: '好' });

    // 模拟崩溃：写到一半的残行（无换行）
    const { appendFile } = await import('node:fs/promises');
    const file = join(root, 'mirror', 'c5', 'messages.ndjson');
    await appendFile(file, '{"actorId":"u1","kind":"te', 'utf8');

    // 修复前：残行被报告为畸形，但读不会返回撕裂尾部
    const before = await readMessages(root, 'c5');
    assert.equal(before.messages.length, 1);
    assert.equal(before.malformed.length, 1);

    // 下一次 append 触发写路径截断
    await appendMessage(root, 'c5', { actorId: 'u1', kind: 'text', text: '之后' });

    const after = await readMessages(root, 'c5');
    assert.equal(after.malformed.length, 0, '撕裂尾部已被截断');
    assert.deepEqual(after.messages.map((m) => m.text), ['好', '之后']);
    assert.deepEqual(after.messages.map((m) => m.seq), [1, 2], 'seq 连续，未被残行污染');
  });
});

test('中间坏行不被静默丢弃，仍然报畸形', async () => {
  await withHome(async (root) => {
    await createConversation(root, 'c5b', [{ actorId: 'u1', kind: 'human', role: 'owner' }]);
    await appendMessage(root, 'c5b', { actorId: 'u1', kind: 'text', text: '第一条' });

    // 中间插入坏行（带换行，不是撕裂尾部）
    const { appendFile } = await import('node:fs/promises');
    const file = join(root, 'mirror', 'c5b', 'messages.ndjson');
    await appendFile(file, '{"kind":"te\n', 'utf8');
    await appendMessage(root, 'c5b', { actorId: 'u1', kind: 'text', text: '第三条' });

    const result = await readMessages(root, 'c5b');
    // 中间坏行属真损坏：报告而不静默丢弃（丢弃会掩盖数据问题）
    assert.equal(result.malformed.length, 1);
    assert.equal(result.malformed[0]?.lineNumber, 2);
    assert.deepEqual(result.messages.map((m) => m.text), ['第一条', '第三条']);
  });
});

test('durable=false 时 append 可见，flush 提供持久性屏障', async () => {
  await withHome(async (root) => {
    await createConversation(root, 'c5c', [{ actorId: 'u1', kind: 'human', role: 'owner' }]);

    await appendMessage(
      root,
      'c5c',
      { actorId: 'u1', kind: 'text', text: '缓冲' },
      { durable: false },
    );
    const visible = await readMessages(root, 'c5c');
    assert.deepEqual(visible.messages.map((m) => m.text), ['缓冲']);

    await flushConversation(root, 'c5c');
    assert.equal((await readMessages(root, 'c5c')).messages.length, 1);
  });
});

test('flush 对空会话是幂等 no-op', async () => {
  await withHome(async (root) => {
    await createConversation(root, 'c5d', [{ actorId: 'u1', kind: 'human', role: 'owner' }]);
    await flushConversation(root, 'c5d');
    assert.equal((await readMessages(root, 'c5d')).messages.length, 0);
  });
});

test('空文本被拒绝', async () => {
  await withHome(async (root) => {
    await createConversation(root, 'c6', [{ actorId: 'u1', kind: 'human', role: 'owner' }]);
    await assert.rejects(
      () => appendMessage(root, 'c6', { actorId: 'u1', kind: 'text', text: '   ' }),
      /不能为空/,
    );
  });
});

test('附件内容寻址并去重，可校验哈希', async () => {
  await withHome(async (root, base) => {
    await createConversation(root, 'c7', [{ actorId: 'u1', kind: 'human', role: 'owner' }]);
    const file = join(base, 'a.txt');
    await writeFile(file, 'hello', 'utf8');

    const ref1 = await addAttachment(root, 'c7', file);
    const ref2 = await addAttachment(root, 'c7', file);
    assert.equal(ref1.sha256, ref2.sha256);
    assert.equal(ref1.size, 5);
    assert.ok(ref1.path?.startsWith('attachment/'));

    assert.equal(await verifyAttachment(root, 'c7', ref1), true);
    assert.equal(
      await verifyAttachment(root, 'c7', { ...ref1, sha256: 'deadbeef' }),
      false,
    );
  });
});

test('会话成员与 hasHuman', async () => {
  await withHome(async (root) => {
    const meta = await createConversation(root, 'c8', [
      { actorId: 'u1', kind: 'human', role: 'owner' },
    ]);
    assert.equal(hasHuman(meta), true);

    await addParticipant(root, 'c8', { actorId: 'a1', kind: 'agent', role: 'member' });
    const loaded = await loadMeta(root, 'c8');
    assert.equal(loaded?.participants.length, 2);

    const agentOnly = await createConversation(root, 'c9', [
      { actorId: 'a1', kind: 'agent', role: 'owner' },
      { actorId: 'a2', kind: 'agent', role: 'member' },
    ]);
    assert.equal(hasHuman(agentOnly), false);
  });
});

test('重复参与者被拒绝', async () => {
  await withHome(async (root) => {
    await assert.rejects(
      () =>
        createConversation(root, 'dup', [
          { actorId: 'u1', kind: 'human', role: 'owner' },
          { actorId: 'u1', kind: 'agent', role: 'member' },
        ]),
      /参与者重复/,
    );
  });
});

test('已读与待处理是两个独立指针', async () => {
  await withHome(async (root) => {
    await createConversation(root, 'c10', [{ actorId: 'u1', kind: 'human', role: 'owner' }]);
    await appendMessage(root, 'c10', { actorId: 'u1', kind: 'text', text: 'm1' });
    await appendMessage(root, 'c10', { actorId: 'u1', kind: 'text', text: 'm2' });

    // 看到了第一条，但决定稍后回
    const deferred = await defer(root, 'c10', 'a1', 1);
    assert.equal(deferred.lastReadSeq, 1);
    // pendingSet 现在是条目数组（含 since/deferCount/lastReason），
    // 断言只看 seq 列表——那些额外字段是给"反复搁置"判断用的。
    assert.deepEqual(deferred.pendingSet.map((e) => e.seq), [1]);

    // 已读前进，但待办仍在——"已读 ≠ 已处理"
    const read = await markRead(root, 'c10', 'a1', 2);
    assert.equal(read.lastReadSeq, 2);
    assert.deepEqual(read.pendingSet.map((e) => e.seq), [1]);

    // 处理完才销账
    const settled = await settle(root, 'c10', 'a1', 1);
    assert.deepEqual(settled.pendingSet.map((e) => e.seq), []);

    const cursor = await loadCursor(root, 'c10', 'a1');
    assert.equal(cursor.lastReadSeq, 2);
  });
});

test('已读游标只前进不后退', async () => {
  await withHome(async (root) => {
    await createConversation(root, 'c11', [{ actorId: 'u1', kind: 'human', role: 'owner' }]);
    await markRead(root, 'c11', 'a1', 5);
    const back = await markRead(root, 'c11', 'a1', 2);
    assert.equal(back.lastReadSeq, 5);
  });
});

test('并发追加不会拿到重复 seq', async () => {
  await withHome(async (root) => {
    await createConversation(root, 'c12', [{ actorId: 'u1', kind: 'human', role: 'owner' }]);
    // 同一进程内的并发：锁保证串行分配
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        appendMessage(root, 'c12', { actorId: 'u1', kind: 'text', text: `m${i}` }),
      ),
    );
    const seqs = results.map((r) => r.seq).sort((a, b) => a - b);
    assert.deepEqual(seqs, Array.from({ length: 12 }, (_, i) => i + 1));
  });
});

test('conversationId 不能穿越目录', async () => {
  await withHome(async (root) => {
    await assert.rejects(
      () => createConversation(root, '../escape', [{ actorId: 'u1', kind: 'human', role: 'owner' }]),
      /不能包含路径分隔符/,
    );
  });
});
