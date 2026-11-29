/**
 * 未读 burst 计数测试（P1）。
 *
 * 核心性质：
 *   ① **一个 burst 只算一次**（同一轮的多个碎片不该算成多条）
 *   ② 在底部不收未读
 *   ③ 滚回底部自动清零
 *   ④ 重复刷新同一批消息不重复计数
 *   ⑤ 没有 burstId 的单条消息各自算一个
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  burstKeyOf,
  createUnreadState,
  updateUnread,
  resetUnread,
  type BurstLike,
} from '../src/unread-burst.js';

function msg(id: string, burstId?: string): BurstLike {
  return burstId === undefined ? { id } : { id, burstId };
}

// ══════════════════════════════════════════════════
// burstKeyOf
// ══════════════════════════════════════════════════

test('有 burstId 时用它', () => {
  assert.equal(burstKeyOf(msg('1', 'burst-a')), 'b:burst-a');
});

test('两个碎片同 burst → 同键', () => {
  assert.equal(burstKeyOf(msg('1', 'b1')), burstKeyOf(msg('2', 'b1')));
});

test('★ 没有 burstId 时用消息 id（不合并）', () => {
  assert.equal(burstKeyOf(msg('1')), 'm:1');
  assert.notEqual(burstKeyOf(msg('1')), burstKeyOf(msg('2')));
});

test('空字符串 burstId 当作没有', () => {
  assert.equal(burstKeyOf({ id: '1', burstId: '' }), 'm:1');
});

test('null burstId 当作没有', () => {
  assert.equal(burstKeyOf({ id: '1', burstId: null }), 'm:1');
});

// ══════════════════════════════════════════════════
// ★★ 一个 burst 只算一次
// ══════════════════════════════════════════════════

test('★★ 同一轮 5 个碎片 → 只算 1 条未读', () => {
  /*
   * 实测：seq 445–449 是同一轮的 5 条碎片。
   * 如果按条计数会说"5 条新消息"，但实际只有 1 个回答。
   */
  let state = createUnreadState();
  const burst = [
    msg('445', 'turn-1'),
    msg('446', 'turn-1'),
    msg('447', 'turn-1'),
    msg('448', 'turn-1'),
    msg('449', 'turn-1'),
  ];
  state = updateUnread(state, burst, false);
  assert.equal(state.unread, 1, '5 个碎片应算 1 条');
});

test('★★ 两个不同 burst → 算 2 条', () => {
  let state = createUnreadState();
  state = updateUnread(state, [msg('1', 'a'), msg('2', 'a')], false);
  state = updateUnread(state, [msg('1', 'a'), msg('2', 'a'), msg('3', 'b')], false);
  assert.equal(state.unread, 2);
});

test('★ 分次到达的碎片不重复计数', () => {
  let state = createUnreadState();
  // 碎片逐个到达
  for (const id of ['1', '2', '3', '4', '5']) {
    state = updateUnread(state, [msg(id, 'turn-1')], false);
  }
  assert.equal(state.unread, 1);
});

// ══════════════════════════════════════════════════
// 在底部
// ══════════════════════════════════════════════════

test('★ 在底部不收未读', () => {
  let state = createUnreadState();
  state = updateUnread(state, [msg('1', 'a')], true);
  assert.equal(state.unread, 0);
});

test('★ 在底部时后续新 burst 也不计数', () => {
  let state = createUnreadState();
  state = updateUnread(state, [msg('1', 'a')], true);
  state = updateUnread(state, [msg('1', 'a'), msg('2', 'b')], true);
  assert.equal(state.unread, 0);
});

// ══════════════════════════════════════════════════
// ★★ 滚回底部清零
// ══════════════════════════════════════════════════

test('★★ 离开底部积累未读，滚回来清零', () => {
  let state = createUnreadState();
  // 先在底部看到第一批
  state = updateUnread(state, [msg('1', 'a')], true);
  assert.equal(state.unread, 0);

  // 往上读，新回复到达
  state = updateUnread(state, [msg('1', 'a'), msg('2', 'b')], false);
  assert.equal(state.unread, 1);
  state = updateUnread(state, [msg('1', 'a'), msg('2', 'b'), msg('3', 'c')], false);
  assert.equal(state.unread, 2);

  // 滚回底部
  state = updateUnread(state, [msg('1', 'a'), msg('2', 'b'), msg('3', 'c')], true);
  assert.equal(state.unread, 0, '回底部应清零');
});

test('★ 清零后再离开，只算新的', () => {
  let state = createUnreadState();
  state = updateUnread(state, [msg('1', 'a')], false);
  assert.equal(state.unread, 1);
  state = updateUnread(state, [msg('1', 'a')], true);
  assert.equal(state.unread, 0);
  // 新 burst
  state = updateUnread(state, [msg('1', 'a'), msg('2', 'b')], false);
  assert.equal(state.unread, 1, '只算新出现的那条');
});

// ══════════════════════════════════════════════════
// 幂等
// ══════════════════════════════════════════════════

test('★ 重复刷新同一批消息不重复计数', () => {
  let state = createUnreadState();
  state = updateUnread(state, [msg('1', 'a')], false);
  const once = state.unread;
  for (let i = 0; i < 5; i += 1) {
    state = updateUnread(state, [msg('1', 'a')], false);
  }
  assert.equal(state.unread, once);
});

test('★ 不可变：不修改入参', () => {
  const before = createUnreadState();
  before.seen.add('b:x');
  before.unread = 7;
  const after = updateUnread(before, [msg('1', 'a')], false);
  assert.equal(before.unread, 7, '入参不该被改');
  assert.equal(before.seen.has('b:a'), false);
  assert.equal(after.unread, 8);
});

test('★ 无变化时返回同一对象（省一次渲染）', () => {
  let state = createUnreadState();
  state = updateUnread(state, [msg('1', 'a')], true);
  const same = updateUnread(state, [msg('1', 'a')], true);
  assert.equal(same, state, '无变化应返回原对象');
});

// ══════════════════════════════════════════════════
// 边界
// ══════════════════════════════════════════════════

test('空列表不改变状态', () => {
  let state = createUnreadState();
  state = updateUnread(state, [msg('1', 'a')], false);
  const before = state.unread;
  state = updateUnread(state, [], false);
  assert.equal(state.unread, before);
});

test('reset 清空', () => {
  let state = createUnreadState();
  state = updateUnread(state, [msg('1', 'a')], false);
  state = resetUnread();
  assert.equal(state.unread, 0);
  assert.equal(state.seen.size, 0);
});

test('★ 永不抛错（缺字段的消息）', () => {
  const weird: BurstLike[] = [
    { id: '1' },
    { id: '2', burstId: null },
    { id: '3', burstId: '' },
  ];
  assert.doesNotThrow(() => updateUnread(createUnreadState(), weird, false));
});
