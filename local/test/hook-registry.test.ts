/**
 * 钩子注册表测试（A23 / A24）。
 *
 * 覆盖 `docs/replication/07-k6-hooks.md` 里的每个分支：
 *   ① 五种事件都在
 *   ② 注册/注销/重复 id
 *   ③ matcher 过滤，且跳过要留痕（判据 6：沉默也留痕）
 *   ④ deny 短路，被短路的记进 skipped
 *   ⑤ ask 不短路（后面的可能 deny）
 *   ⑥ 抛异常 fail closed
 *   ⑦ additionalContexts 全部保留（即使 deny）
 *   ⑧ 与 ToolPipeline 的桥接：旧 hooks[] 写法仍可用
 *   ⑨ hook-context 段进装配
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  HookRegistry,
  HOOK_EVENTS,
  toolPhaseToHookEvent,
  adaptToolHook,
  type HookEvent,
  type HookRequest,
} from '../src/hook-registry.js';
import { ToolPipeline, type ToolHook } from '../src/tool-pipeline.js';
import { hookContextsToSegments, assemble, KIND_ORDER } from '../src/assemble.js';

function fixedClock(): () => number {
  let t = 0;
  return () => t++;
}

function req(over: Partial<HookRequest> = {}): Omit<HookRequest, 'event'> {
  return { agentId: 'a-1', ...over };
}

// ── ① 事件清单 ────────────────────────────────────

test('五种事件都在 HOOK_EVENTS 里，且顺序稳定', () => {
  assert.deepEqual(HOOK_EVENTS, [
    'SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PreCompact',
  ]);
});

test('toolPhaseToHookEvent 映射正确', () => {
  assert.equal(toolPhaseToHookEvent('pre'), 'PreToolUse');
  assert.equal(toolPhaseToHookEvent('post'), 'PostToolUse');
});

// ── ② 注册与注销 ──────────────────────────────────

test('注册后 list 能查到', () => {
  const r = new HookRegistry();
  r.register({ id: 'h1', event: 'SessionStart', run: () => ({}) });
  assert.equal(r.list('SessionStart').length, 1);
  assert.equal(r.has('SessionStart'), true);
  assert.equal(r.has('PreCompact'), false);
});

test('重复 id 注册报错（不静默覆盖）', () => {
  const r = new HookRegistry();
  r.register({ id: 'h1', event: 'PreToolUse', run: () => ({}) });
  assert.throws(() => r.register({ id: 'h1', event: 'PreToolUse', run: () => ({}) }), /重复/);
});

test('同一 id 在不同事件下可以共存', () => {
  const r = new HookRegistry();
  r.register({ id: 'same', event: 'PreToolUse', run: () => ({}) });
  r.register({ id: 'same', event: 'PostToolUse', run: () => ({}) });
  assert.equal(r.list('PreToolUse').length, 1);
  assert.equal(r.list('PostToolUse').length, 1);
});

test('空 id 报错', () => {
  const r = new HookRegistry();
  assert.throws(() => r.register({ id: '  ', event: 'PreToolUse', run: () => ({}) }), /id/);
});

test('注销返回是否真的注销了', () => {
  const r = new HookRegistry();
  r.register({ id: 'h1', event: 'PreToolUse', run: () => ({}) });
  assert.equal(r.unregister('PreToolUse', 'h1'), true);
  assert.equal(r.unregister('PreToolUse', 'h1'), false);
  assert.equal(r.unregister('PreToolUse', 'nope'), false);
  assert.equal(r.list('PreToolUse').length, 0);
});

// ── ③ matcher 与 skipped 留痕 ─────────────────────

test('matcher 不匹配时跳过，且记进 skipped（沉默也留痕）', async () => {
  const r = new HookRegistry();
  let ran = false;
  r.register({
    id: 'only-sleep', event: 'PreToolUse',
    matcher: (q) => q.toolName === 'sleep',
    run: () => { ran = true; return { decision: 'deny', reason: '不' }; },
  });

  const res = await r.run('PreToolUse', req({ toolName: 'echo' }));
  assert.equal(ran, false);
  assert.equal(res.decision, undefined, '没跑就不该有结论');
  assert.deepEqual(res.skipped, ['only-sleep(matcher)']);
  assert.equal(res.records.length, 0);
});

// ── ④ deny 短路 ───────────────────────────────────

test('deny 短路：后面的钩子不跑，且记进 skipped', async () => {
  const r = new HookRegistry();
  let laterRan = false;
  r.register({ id: 'first', event: 'PreToolUse', run: () => ({ decision: 'deny', reason: '前面拒' }) });
  r.register({ id: 'later', event: 'PreToolUse', run: () => { laterRan = true; return {}; } });

  const res = await r.run('PreToolUse', req({ toolName: 'echo' }));
  assert.equal(res.decision, 'deny');
  assert.equal(res.reason, '前面拒');
  assert.equal(laterRan, false);
  assert.deepEqual(res.skipped, ['later(short-circuit)']);
  assert.equal(res.records.length, 1, '只跑了第一条');
});

// ── ⑤ ask 不短路 ──────────────────────────────────

test('ask 不短路：后面的钩子仍会跑，最终 deny 覆盖 ask', async () => {
  const r = new HookRegistry();
  let laterRan = false;
  r.register({ id: 'asker', event: 'PreToolUse', run: () => ({ decision: 'ask', reason: '要审批' }) });
  r.register({ id: 'denier', event: 'PreToolUse', run: () => { laterRan = true; return { decision: 'deny', reason: '后来拒' }; } });

  const res = await r.run('PreToolUse', req({ toolName: 'echo' }));
  assert.equal(laterRan, true, 'ask 不该短路');
  assert.equal(res.decision, 'deny', 'deny 优先于 ask');
  assert.equal(res.reason, '后来拒');
  assert.equal(res.records.length, 2);
});

test('只有 ask 时结论是 ask', async () => {
  const r = new HookRegistry();
  r.register({ id: 'asker', event: 'UserPromptSubmit', run: () => ({ decision: 'ask', reason: '要问一下' }) });
  const res = await r.run('UserPromptSubmit', req({ promptText: '你好' }));
  assert.equal(res.decision, 'ask');
  assert.equal(res.reason, '要问一下');
});

// ── ⑥ 抛异常 fail closed ──────────────────────────

test('钩子抛异常：fail closed 成 deny，且 threw=true', async () => {
  const r = new HookRegistry();
  r.register({ id: 'boom', event: 'PreToolUse', run: () => { throw new Error('崩了'); } });

  const res = await r.run('PreToolUse', req({ toolName: 'echo' }));
  assert.equal(res.decision, 'deny');
  assert.match(res.reason!, /崩了/);
  assert.equal(res.records.length, 1);
  assert.equal(res.records[0]!.threw, true);
  assert.equal(res.records[0]!.hookId, 'boom');
});

/*
 * ★★★ 这个测试是为区分「记录里的 decision」与「返回值里的 decision」而存在的。
 *
 * 〔为什么需要它〕破坏验证发现：把抛异常分支 records 里的
 * decision 从 'deny' 改成 'allow'，测试仍然全绿 ——
 * 因为既有测试只断言了返回值的 decision，没断言**记录里**的 decision。
 *
 * 记录是留痕（判据 6）：如果记录说「allow」而实际 fail closed 成 deny，
 * 事后追查会被误导。所以两者都必须对。
 */
test('★ 抛异常时记录里的 decision 也必须是 deny（不只是返回值）', async () => {
  const r = new HookRegistry();
  r.register({ id: 'boom', event: 'PreToolUse', run: () => { throw new Error('崩'); } });

  const res = await r.run('PreToolUse', req({ toolName: 'echo' }));
  assert.equal(res.records.length, 1);
  assert.equal(
    res.records[0]!.decision,
    'deny',
    '留痕里的 decision 必须是 deny —— 记录说 allow 会误导事后追查',
  );
});

test('抛异常也短路：后面的钩子不跑', async () => {
  const r = new HookRegistry();
  let laterRan = false;
  r.register({ id: 'boom', event: 'PreToolUse', run: () => { throw new Error('x'); } });
  r.register({ id: 'later', event: 'PreToolUse', run: () => { laterRan = true; return {}; } });

  const res = await r.run('PreToolUse', req({ toolName: 'echo' }));
  assert.equal(laterRan, false);
  assert.deepEqual(res.skipped, ['later(short-circuit)']);
});

// ── ⑦ additionalContexts 保留 ─────────────────────

test('前面钩子追加的上下文在 deny 时不丢', async () => {
  const r = new HookRegistry();
  r.register({ id: 'note', event: 'PreToolUse', run: () => ({ additionalContexts: ['先说一句'] }) });
  r.register({ id: 'denier', event: 'PreToolUse', run: () => ({ decision: 'deny', reason: '后来拒' }) });

  const res = await r.run('PreToolUse', req({ toolName: 'echo' }));
  assert.equal(res.decision, 'deny');
  assert.deepEqual(res.additionalContexts, ['先说一句'], '为什么被拒本身是信息');
});

test('多个钩子的上下文按注册顺序累加', async () => {
  const r = new HookRegistry();
  r.register({ id: 'a', event: 'PreToolUse', run: () => ({ additionalContexts: ['甲'] }) });
  r.register({ id: 'b', event: 'PreToolUse', run: () => ({ additionalContexts: ['乙', '丙'] }) });

  const res = await r.run('PreToolUse', req({ toolName: 'echo' }));
  assert.deepEqual(res.additionalContexts, ['甲', '乙', '丙']);
});

test('没有钩子时：结果是空，不报错（空分支显式测）', async () => {
  const r = new HookRegistry();
  const res = await r.run('PreCompact', req({ tokensBefore: 100, windowTokens: 1000 }));
  assert.equal(res.decision, undefined);
  assert.deepEqual(res.additionalContexts, []);
  assert.equal(res.records.length, 0);
  assert.equal(res.skipped.length, 0);
});

test('钩子只收到自己事件的请求', async () => {
  const r = new HookRegistry();
  const seen: HookEvent[] = [];
  r.register({ id: 's', event: 'SessionStart', run: (q) => { seen.push(q.event); return {}; } });
  r.register({ id: 'u', event: 'UserPromptSubmit', run: (q) => { seen.push(q.event); return {}; } });

  await r.run('SessionStart', req());
  assert.deepEqual(seen, ['SessionStart'], 'UserPromptSubmit 的钩子不该跑');
});

// ── ⑧ 与 ToolPipeline 桥接 ────────────────────────

test('旧的 hooks[] 写法仍然生效（向后兼容）', async () => {
  const legacy: ToolHook[] = [
    { event: 'pre', run: () => ({ decision: 'deny', reason: '旧写法' }) },
  ];
  const p = new ToolPipeline({ now: fixedClock(), hooks: legacy });
  const outcome = await p.runHooks('pre', {
    toolName: 'echo', agentId: 'a-1', toolUseId: 'id', args: {},
  });
  assert.equal(outcome.decision, 'deny');
  assert.match(outcome.reason!, /旧写法/);
});

test('registry 与 hooks 并存时都生效', async () => {
  const registry = new HookRegistry();
  registry.register({ id: 'new', event: 'PreToolUse', run: () => ({ additionalContexts: ['新'] }) });
  const legacy: ToolHook[] = [
    { event: 'pre', run: () => ({ additionalContexts: ['旧'] }) },
  ];
  const p = new ToolPipeline({ now: fixedClock(), registry, hooks: legacy });

  const outcome = await p.runHooks('pre', {
    toolName: 'echo', agentId: 'a-1', toolUseId: 'id', args: {},
  });
  assert.deepEqual(outcome.additionalContexts, ['新', '旧'], 'registry 先注册，所以先跑');
});

test('ToolPipeline.hooks 暴露注册表，可挂会话级钩子', () => {
  const p = new ToolPipeline({ now: fixedClock() });
  p.hooks.register({ id: 'session', event: 'SessionStart', run: () => ({}) });
  assert.equal(p.hooks.has('SessionStart'), true);
});

test('adaptToolHook 生成的 id 稳定且含阶段', () => {
  const h: ToolHook = { event: 'post', run: () => ({}) };
  assert.equal(adaptToolHook(h, 0).id, 'tool-hook-post-0');
  assert.equal(adaptToolHook(h, 0).event, 'PostToolUse');
});

// ── ⑨ hook-context 段进装配 ───────────────────────

test('hook-context 在 KIND_ORDER 里，排在 trigger 之后 recent 之前', () => {
  const i = KIND_ORDER.indexOf('hook-context');
  assert.ok(i >= 0, 'hook-context 必须存在于 KIND_ORDER');
  assert.equal(KIND_ORDER[i - 1], 'trigger');
  assert.equal(KIND_ORDER[i + 1], 'recent');
});

test('hookContextsToSegments 生成 Optional/Commentary 段', () => {
  const segs = hookContextsToSegments(['要小心'], 'echo');
  assert.equal(segs.length, 1);
  assert.equal(segs[0]!.kind, 'hook-context');
  assert.deepEqual(segs[0]!.retention, { kind: 'Optional', priority: 'Commentary' });
  assert.equal(segs[0]!.text, '要小心');
  assert.equal(segs[0]!.id, 'hook:echo:0');
});

test('hookContextsToSegments 空数组生成空段（空分支显式测）', () => {
  assert.deepEqual(hookContextsToSegments([], 'echo'), []);
});

test('钩子上下文能被装配保留', () => {
  const segs = hookContextsToSegments(['提醒一句'], 'echo');
  const r = assemble({
    segments: segs,
    windowTokens: 10_000,
    contextWatermark: 0,
  });
  assert.equal(r.ok, true);
  const kept = r.kept.filter((s) => s.kind === 'hook-context');
  assert.equal(kept.length, 1);
  assert.equal(kept[0]!.text, '提醒一句');
});

test('预算极紧时钩子上下文被驱逐，且驱逐留痕（判据 6）', () => {
  const segs = [
    ...hookContextsToSegments(['很长的一段'.repeat(200)], 'echo'),
    { id: 'req', kind: 'identity' as const, retention: { kind: 'Required' as const }, text: '身份' },
  ];
  const r = assemble({ segments: segs, windowTokens: 60, contextWatermark: 0 });
  const evictedHook = r.evicted.filter((s) => s.kind === 'hook-context');
  assert.equal(evictedHook.length, 1, '被驱逐要留在 evicted 里');
});
