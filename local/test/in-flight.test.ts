/**
 * 「正在处理」动态事实测试。
 *
 * ── 为什么这是 C 阶段的第二次尝试 ──────────────────
 *
 * 第 40 轮我加了「还有谁被叫醒」，实测**无效**（仍 5/5 全员回）。
 * 后来想清楚了原因：
 *
 *   所有 agent 是**同时**被唤醒的。那一刻**谁都没说话**——
 *   所以"有人已经回了"这个信息在唤醒时根本不存在。
 *   "有人也在场"是个**静态**事实，它不随时间变化，
 *   也就无法回答"该不该现在说"。
 *
 * 人类群聊靠的不是"知道有人在"，而是**看到别人正在打字**。
 * 那是一个**动态**事实：此刻有人正在处理，我可以等。
 *
 * ── 本组盯住三件事 ────────────────────────────────
 *
 * ① 登记/撤销正确，且不串会话
 * ② ★ 它只陈述事实，不含任何指令（不越线成中央调度器）
 * ③ ★ 撤销后不再显示（否则会永远说"有人在处理"）
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { InFlight } from '../src/peer-bus.js';
import { ensureAgentConfig } from '../src/agent-state.js';
import { createConversation } from '../src/conversation.js';
import { appendMessage } from '../src/message.js';
import { collectSegments } from '../src/agent-chat.js';

// ══════════════════════════════════════════════════
// ① InFlight 本身
// ══════════════════════════════════════════════════

test('★ 登记后别人能看到我（不含自己）', () => {
  const f = new InFlight();
  f.begin('c1', 5, 'a-1');
  f.begin('c1', 5, 'a-2');
  assert.deepEqual(f.othersOn('c1', 5, 'a-1'), ['a-2']);
  assert.deepEqual(f.othersOn('c1', 5, 'a-2'), ['a-1']);
  assert.deepEqual(f.othersOn('c1', 5, 'a-3'), ['a-1', 'a-2'], '不在场的人看到全部');
});

test('★ 撤销后不再显示（否则会永远说"有人在处理"）', () => {
  const f = new InFlight();
  f.begin('c1', 5, 'a-1');
  f.begin('c1', 5, 'a-2');
  f.end('c1', 5, 'a-2');
  assert.deepEqual(f.othersOn('c1', 5, 'a-1'), []);
});

test('不串会话、不串 seq', () => {
  const f = new InFlight();
  f.begin('c1', 5, 'a-1');
  assert.deepEqual(f.othersOn('c2', 5, 'a-9'), [], '别的会话不该看到');
  assert.deepEqual(f.othersOn('c1', 6, 'a-9'), [], '别的 seq 不该看到');
});

test('全部撤销后回收 key（长期运行不涨内存）', () => {
  const f = new InFlight();
  f.begin('c1', 5, 'a-1');
  assert.equal(f.size(), 1);
  f.end('c1', 5, 'a-1');
  assert.equal(f.size(), 0);
});

test('重复 begin 幂等；重复 end 不崩', () => {
  const f = new InFlight();
  f.begin('c1', 5, 'a-1');
  f.begin('c1', 5, 'a-1');
  assert.equal(f.size(), 1);
  f.end('c1', 5, 'a-1');
  assert.doesNotThrow(() => f.end('c1', 5, 'a-1'));
});

test('顺序稳定（同一状态产生同样文本，可测试可审计）', () => {
  const f = new InFlight();
  f.begin('c1', 5, 'z-9');
  f.begin('c1', 5, 'a-1');
  assert.deepEqual(f.othersOn('c1', 5, 'x'), ['a-1', 'z-9'], '按字母序');
});

// ══════════════════════════════════════════════════
// ② ★ 装配里的陈述只讲事实
// ══════════════════════════════════════════════════

async function segmentsWith(others: string[]): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'jlc-inflight-'));
  try {
    await ensureAgentConfig(root, 'a-1');
    await createConversation(root, 'c1', [
      { actorId: 'u-1', kind: 'human', role: 'owner' },
      { actorId: 'a-1', kind: 'agent', role: 'member' },
      { actorId: 'a-2', kind: 'agent', role: 'member' },
    ]);
    const m = await appendMessage(root, 'c1', {
      actorId: 'u-1',
      kind: 'text',
      text: '两位都在吧，说说你们各自负责什么',
    });
    const segs = await collectSegments(
      root,
      'c1',
      { seq: m.seq, source: 'MESSAGE', alsoWoken: ['a-2'] },
      'a-1',
      others,
    );
    return segs.find((s) => s.id === 'presence')?.text ?? '';
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('★ 有人在处理时，装配里明确说出来', async () => {
  const text = await segmentsWith(['a-2']);
  assert.match(text, /正在处理这条消息/);
  assert.match(text, /a-2/);
});

test('没人处理时不说这句（不制造假信息）', async () => {
  const text = await segmentsWith([]);
  assert.ok(!text.includes('正在处理这条消息'));
});

test('★ 只说事实，不含任何指令（不能越线成中央调度器）', async () => {
  // 〔为什么这条必须有〕协作 §17 #1 否决「中央调度器决定谁说话」：
  // "那是机器模型。群里五个人不会因为多一个人就崩，因为每个人本来就独立跑着"。
  // 一旦这里写成"有人在处理，你就别回了"，就成了调度器。
  const text = await segmentsWith(['a-2']);
  const forbidden = [/你应该/, /请不要/, /别回/, /不需要回复/, /轮到/, /你必须/, /让给他/];
  for (const re of forbidden) {
    assert.ok(!re.test(text), `presence 里出现了指令：${re}`);
  }
});

test('★ 说的是"正在处理"，不是"已经回了"（不能撒谎）', async () => {
  // 〔为什么〕这个信息在唤醒时必然还没发生——所有 agent 是同时被唤醒的。
  // 声称"已经回了"会是假信息。
  const text = await segmentsWith(['a-2']);
  assert.match(text, /正在处理/);
  assert.ok(!/已经回复|已经答了|已经说过/.test(text), '不能声称别人已经回复');
});
