/**
 * 工具循环测试。
 *
 * **核心命题（范式 §2.4）：Agent 可以自由，但不能没有刹车。**
 * 刹车必须由内核强制（"步数、超时、中断属于内核能力，必须由执行器强制"）：
 *   ① 最大步数        达到即中止，明确报告 steps_exhausted
 *   ② 总超时          超过即中止
 *   ③ 可中断          收到 abort 立刻停止
 *   ④ 每步可观测      onStep 逐步回调
 *   ⑤ 失败显式落库    工具错误变成结构化结果，不中断整轮
 *
 * 其余：
 *   ⑥ 不认识的工具 → unknown 结果，不抛错
 *   ⑦ 参数不是合法 JSON → invalid 结果，不抛错
 *   ⑧ 模型抛错 → failed，带 error
 *   ⑨ 拿到 actions 就结束，不再继续循环
 *
 * 全部用桩模型（注入 callModel），不碰网络。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { ToolRegistry, type ToolDefinition } from '../src/tools.js';
import { readFileTool } from '../src/tools-fs.js';
import { assemble } from '../src/assemble.js';
import type { WakeRequest } from '../src/wake.js';
import type { ModelConfig, ModelResult, ToolCallRequest } from '../src/model.js';
import { runToolLoop, type ToolLoopStep } from '../src/tool-loop.js';
import { Broadcaster, type BroadcastEvent } from '../src/broadcast.js';

const modelConfig: ModelConfig = {
  baseUrl: 'https://example.invalid',
  apiKey: 'test',
  model: 'test',
  thinking: false,
  reasoningEffort: 'low',
  timeoutMs: 5000,
  maxRetries: 0,
};

function wake(): WakeRequest {
  return { agentId: 'a-1', conversationId: 'c-1', source: 'MESSAGE', seq: 5, reason: '单聊' };
}

function context() {
  return assemble({
    windowTokens: 8000,
    contextWatermark: 5,
    segments: [
      { id: 'id', kind: 'identity', retention: { kind: 'Required' }, text: '你是助手' },
      { id: 'm', kind: 'mentioned', retention: { kind: 'Required' }, text: 'u-1: 看下 a.txt', seq: 5 },
    ],
  });
}

function result(over: Partial<ModelResult> = {}): ModelResult {
  return {
    content: '',
    toolCalls: [],
    reasoning: null,
    usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15, reasoningTokens: 0, cacheHitTokens: 0, cacheMissTokens: 10 },
    model: 'stub',
    latencyMs: 1,
    ...over,
  };
}

function toolCall(name: string, args: unknown = { path: 'a.txt' }, id = `call_${name}`): ToolCallRequest {
  return { id, type: 'function', function: { name, arguments: JSON.stringify(args) } };
}

/** 按脚本返回的桩模型。 */
type ScriptStep =
  | { kind: 'call'; calls: ToolCallRequest[] }
  | { kind: 'actions'; text: string }
  | { kind: 'throw'; message: string }
  | { kind: 'hang' }
  | { kind: 'raw'; content: string };

function stubModel(script: ScriptStep[]): typeof import('../src/model.js').chatComplete {
  let i = 0;
  return async () => {
    const step = script[Math.min(i, script.length - 1)];
    i += 1;
    if (step === undefined) return result();
    switch (step.kind) {
      case 'throw':
        throw new Error(step.message);
      case 'hang':
        // 注意：不要 unref——unref 会让 Node 认为没事可做而退出，
        // 测试被 cancelledByParent。这里要真的挂住，让超时逻辑生效。
        await new Promise((r) => setTimeout(r, 300));
        return result();
      case 'actions':
        return result({ content: step.text });
      case 'raw':
        return result({ content: step.content });
      case 'call':
        return result({ toolCalls: step.calls });
    }
  };
}

async function withWorkspace(fn: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'jlc-loop-'));
  try {
    await fn(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function registryOf(tools: ToolDefinition[]): ToolRegistry {
  const r = new ToolRegistry();
  for (const t of tools) {
    type AnyTool = ToolDefinition;
    r.register(t as unknown as AnyTool);
  }
  return r;
}

const ACTIONS_TEXT = '{"reason":"看完了","actions":[{"type":"speak","segments":["好的"]}]}';

async function loop(
  opts: {
    script: ScriptStep[];
    root?: string | null;
    maxSteps?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
    onStep?: (s: ToolLoopStep) => void;
  },
) {
  const registry = registryOf([readFileTool() as unknown as ToolDefinition]);
  return runToolLoop(context(), wake(), {
    agentId: 'a-1',
    registry,
    workspaceRoot: opts.root === undefined ? null : opts.root,
    modelConfig,
    persona: { name: 'a-1', description: 'x', abilities: [], boundaries: [] },
    maxSteps: opts.maxSteps ?? 5,
    timeoutMs: opts.timeoutMs ?? 5000,
    signal: opts.signal ?? new AbortController().signal,
    callModel: stubModel(opts.script),
    ...(opts.onStep === undefined ? {} : { onStep: opts.onStep }),
  });
}

// ══════════════════════════════════════════════════
// ① 正常路径
// ══════════════════════════════════════════════════

test('正常：先调工具、再给动作', async () => {
  await withWorkspace(async (root) => {
    await writeFile(join(root, 'a.txt'), 'hello');

    const out = await loop({
      root,
      script: [{ kind: 'call', calls: [toolCall('read_file')] }, { kind: 'actions', text: ACTIONS_TEXT }],
    });

    assert.equal(out.kind, 'actions');
    if (out.kind !== 'actions') return;
    assert.equal(out.steps.length, 2, '一步调工具，一步给动作');
    assert.equal(out.steps[0]?.kind, 'tool_calls');
    assert.equal(out.steps[0]?.results?.[0]?.result.ok, true, '读文件应成功');
    assert.equal(out.steps[1]?.kind, 'actions');
    assert.equal(out.decision.actions[0]?.type, 'speak');
  });
});

test('★ 回传 reasoning_content：带 tools 时历史轮的思考必须原样传回去', async () => {
  // DeepSeek 思考模式文档："携带了 tools 参数的请求，在后续所有请求中，
  // 必须完整回传 reasoning_content 给 API。"
  //
  // 这条测试盯的是**发出去的 messages**，不是返回值——
  // 因为漏回传不会报错（实测 API 宽松），只会静默让模型丢失思考。
  await withWorkspace(async (root) => {
    await writeFile(join(root, 'a.txt'), 'hello');

    const captured: Array<Array<{ role: string; reasoning_content?: string | null }>> = [];
    const script: ScriptStep[] = [
      { kind: 'call', calls: [toolCall('read_file')] },
      { kind: 'actions', text: ACTIONS_TEXT },
    ];
    let index = 0;
    const model: typeof import('../src/model.js').chatComplete = async (messages) => {
      captured.push(messages as Array<{ role: string; reasoning_content?: string | null }>);
      const step = script[Math.min(index, script.length - 1)];
      index += 1;
      if (step === undefined) return result();
      if (step.kind === 'call') {
        return result({
          toolCalls: step.calls,
          content: '我先读一下文件',
          // 关键：给一个可识别的思维链
          reasoning: 'THINKING-MARKER-42',
        });
      }
      return result({ content: ACTIONS_TEXT });
    };

    await runToolLoop(context(), wake(), {
      agentId: 'a-1',
      registry: registryOf([readFileTool() as unknown as ToolDefinition]),
      workspaceRoot: root,
      modelConfig,
      persona: { name: 'a-1', description: 'x', abilities: [], boundaries: [] },
      maxSteps: 5,
      timeoutMs: 5000,
      signal: new AbortController().signal,
      callModel: model,
    });

    // 第二次调用模型时，messages 里必须有一条 assistant 带 reasoning_content
    const second = captured[1];
    assert.ok(second !== undefined, '应该调了两次模型');
    const assistant = second.find((m) => m.role === 'assistant');
    assert.ok(assistant !== undefined, '应该有 assistant 消息');
    assert.equal(
      assistant.reasoning_content,
      'THINKING-MARKER-42',
      '必须原样回传上一轮的思维链',
    );
  });
});

test('reasoning 为 null 时不塞 reasoning_content 字段（避免传 null）', async () => {
  await withWorkspace(async (root) => {
    await writeFile(join(root, 'a.txt'), 'x');
    const captured: Array<Array<{ role: string; reasoning_content?: string | null }>> = [];
    let index = 0;
    const model: typeof import('../src/model.js').chatComplete = async (messages) => {
      captured.push(messages as Array<{ role: string; reasoning_content?: string | null }>);
      index += 1;
      if (index === 1) return result({ toolCalls: [toolCall('read_file')], reasoning: null });
      return result({ content: ACTIONS_TEXT });
    };

    await runToolLoop(context(), wake(), {
      agentId: 'a-1',
      registry: registryOf([readFileTool() as unknown as ToolDefinition]),
      workspaceRoot: root,
      modelConfig,
      persona: { name: 'a-1', description: 'x', abilities: [], boundaries: [] },
      maxSteps: 5,
      timeoutMs: 5000,
      signal: new AbortController().signal,
      callModel: model,
    });

    const assistant = captured[1]?.find((m) => m.role === 'assistant');
    assert.ok(assistant !== undefined);
    assert.ok(!('reasoning_content' in assistant), '没有思考时不该传这个字段');
  });
});

test('正常：直接给动作，不调工具', async () => {
  const out = await loop({ root: null, script: [{ kind: 'actions', text: ACTIONS_TEXT }] });
  assert.equal(out.kind, 'actions');
  assert.equal(out.steps.length, 1);
  assert.equal(out.steps[0]?.kind, 'actions');
});

// ══════════════════════════════════════════════════
// ② 刹车：最大步数（内核强制）
// ══════════════════════════════════════════════════

test('★ 刹车：模型一直调工具，步数到上限就中止（不是"模型忘记"）', async () => {
  await withWorkspace(async (root) => {
    await writeFile(join(root, 'a.txt'), 'x');

    const out = await loop({
      root,
      maxSteps: 3,
      script: [{ kind: 'call', calls: [toolCall('read_file')] }], // 永远调工具
    });

    assert.equal(out.kind, 'steps_exhausted');
    assert.equal(out.steps.length, 3, '恰好跑满 3 步就停');
    assert.ok(out.steps.every((s) => s.kind === 'tool_calls'));
  });
});

test('★ 刹车：步数用尽时明确指出，不是静默返回', async () => {
  await withWorkspace(async (root) => {
    await writeFile(join(root, 'a.txt'), 'x');
    const out = await loop({
      root,
      maxSteps: 1,
      script: [{ kind: 'call', calls: [toolCall('read_file')] }],
    });
    assert.equal(out.kind, 'steps_exhausted');
    assert.equal(out.steps.length, 1);
  });
});

// ══════════════════════════════════════════════════
// ③ 刹车：超时
// ══════════════════════════════════════════════════

test('★ 刹车：总超时到点就中止', async () => {
  await withWorkspace(async (root) => {
    await writeFile(join(root, 'a.txt'), 'x');
    const out = await loop({
      root,
      maxSteps: 100,
      timeoutMs: 50,
      script: [{ kind: 'hang' }],
    });
    // hang 300ms 但 timeout 50ms：必须**恰好**是 timeout
    // （之前断言写成 "timeout || failed" 太松，破坏超时检查也测不出来）
    assert.equal(out.kind, 'timeout', `实际 ${out.kind}`);
    assert.ok(out.steps.length <= 1, '超时后不该继续跑更多步');
  });
});

// ══════════════════════════════════════════════════
// ④ 刹车：可中断
// ══════════════════════════════════════════════════

test('★ 刹车：已 abort 的信号让循环立刻停止', async () => {
  const ac = new AbortController();
  ac.abort();

  const out = await loop({
    root: null,
    signal: ac.signal,
    script: [{ kind: 'actions', text: ACTIONS_TEXT }],
  });

  assert.equal(out.kind, 'failed');
  if (out.kind !== 'failed') return;
  assert.match(out.error, /取消/);
  assert.equal(out.steps.length, 0, 'abort 后一步都不该跑');
});

// ══════════════════════════════════════════════════
// ⑤ 可观测：onStep
// ══════════════════════════════════════════════════

test('可观测：每一步都回调，带 tool 结果与 usage', async () => {
  await withWorkspace(async (root) => {
    await writeFile(join(root, 'a.txt'), 'hello');
    const seen: ToolLoopStep[] = [];

    await loop({
      root,
      script: [{ kind: 'call', calls: [toolCall('read_file')] }, { kind: 'actions', text: ACTIONS_TEXT }],
      onStep: (s) => seen.push(s),
    });

    assert.equal(seen.length, 2);
    assert.equal(seen[0]?.kind, 'tool_calls');
    assert.ok((seen[0]?.usage?.completionTokens ?? 0) > 0, '应记录 token 用量');
    assert.equal(seen[1]?.kind, 'actions');
  });
});

// ══════════════════════════════════════════════════
// ⑥ 工具失败不中断整轮
// ══════════════════════════════════════════════════

test('容错：不认识的工具变成 unknown 结果，循环继续', async () => {
  await withWorkspace(async (root) => {
    const out = await loop({
      root,
      script: [
        { kind: 'call', calls: [toolCall('nonexistent_tool')] },
        { kind: 'actions', text: ACTIONS_TEXT },
      ],
    });

    assert.equal(out.kind, 'actions', '工具不认识不该让整轮失败');
    const first = out.steps[0];
    assert.equal(first?.results?.[0]?.result.code, 'unknown');
  });
});

test('容错：参数不是合法 JSON 变成 invalid 结果，循环继续', async () => {
  await withWorkspace(async (root) => {
    const bad: ToolCallRequest = {
      id: 'call_bad',
      type: 'function',
      function: { name: 'read_file', arguments: '{not json' },
    };
    const out = await loop({
      root,
      script: [{ kind: 'call', calls: [bad] }, { kind: 'actions', text: ACTIONS_TEXT }],
    });

    assert.equal(out.kind, 'actions');
    assert.equal(out.steps[0]?.results?.[0]?.result.code, 'invalid');
  });
});

test('容错：参数不合 schema 变成 invalid 结果（工具不执行）', async () => {
  await withWorkspace(async (root) => {
    const wrongArgs: ToolCallRequest = {
      id: 'call_wrong',
      type: 'function',
      function: { name: 'read_file', arguments: JSON.stringify({ path: 123 }) },
    };
    const out = await loop({
      root,
      script: [{ kind: 'call', calls: [wrongArgs] }, { kind: 'actions', text: ACTIONS_TEXT }],
    });

    assert.equal(out.kind, 'actions');
    assert.equal(out.steps[0]?.results?.[0]?.result.code, 'invalid');
  });
});

test('容错：权限拒绝变成 forbidden 结果，循环继续', async () => {
  await withWorkspace(async (root) => {
    // 绝对路径越界 → forbidden
    const out = await loop({
      root,
      script: [
        { kind: 'call', calls: [toolCall('read_file', { path: 'C:\\Windows\\win.ini' })] },
        { kind: 'actions', text: ACTIONS_TEXT },
      ],
    });
    assert.equal(out.kind, 'actions');
    assert.equal(out.steps[0]?.results?.[0]?.result.code, 'forbidden');
  });
});

test('容错：没有工作区授权时读文件也是 forbidden', async () => {
  const out = await loop({
    root: null,
    script: [{ kind: 'call', calls: [toolCall('read_file')] }, { kind: 'actions', text: ACTIONS_TEXT }],
  });
  assert.equal(out.steps[0]?.results?.[0]?.result.code, 'forbidden');
});

// ══════════════════════════════════════════════════
// ⑦ 模型抛错
// ══════════════════════════════════════════════════

test('模型抛错 → failed，带错误信息', async () => {
  const out = await loop({ root: null, script: [{ kind: 'throw', message: '模型超时' }] });
  assert.equal(out.kind, 'failed');
  if (out.kind !== 'failed') return;
  assert.match(out.error, /模型超时/);
});

test('模型返回非法动作 → failed，不重试（运行时 §7.1）', async () => {
  const out = await loop({ root: null, script: [{ kind: 'raw', content: '我想了想，还是算了吧' }] });
  assert.equal(out.kind, 'failed');
  if (out.kind !== 'failed') return;
  assert.match(out.error, /JSON|actions/);
});

// ══════════════════════════════════════════════════
// ⑧ 一次调用多个工具
// ══════════════════════════════════════════════════

test('一次要三个工具：全部执行，结果都喂回去', async () => {
  await withWorkspace(async (root) => {
    await writeFile(join(root, 'a.txt'), 'x');
    const out = await loop({
      root,
      script: [
        {
          kind: 'call',
          calls: [
            toolCall('read_file', { path: 'a.txt' }, 'c1'),
            toolCall('read_file', { path: 'a.txt' }, 'c2'),
            toolCall('read_file', { path: 'a.txt' }, 'c3'),
          ],
        },
        { kind: 'actions', text: ACTIONS_TEXT },
      ],
    });

    assert.equal(out.kind, 'actions');
    assert.equal(out.steps[0]?.results?.length, 3);
    assert.ok(out.steps[0]?.results?.every((r) => r.result.ok));
  });
});

// ══════════════════════════════════════════════════
// ⑨ 按 agent 过滤生效
// ══════════════════════════════════════════════════

test('过滤：被 deny 的工具调用返回 forbidden', async () => {
  await withWorkspace(async (root) => {
    await writeFile(join(root, 'a.txt'), 'x');
    const registry = registryOf([readFileTool() as unknown as ToolDefinition]);
    registry.restrict('a-1', { deny: ['read_file'] });

    const out = await runToolLoop(context(), wake(), {
      agentId: 'a-1',
      registry,
      workspaceRoot: root,
      modelConfig,
      persona: { name: 'a-1', description: 'x', abilities: [], boundaries: [] },
      maxSteps: 3,
      timeoutMs: 5000,
      signal: new AbortController().signal,
      callModel: stubModel([
        { kind: 'call', calls: [toolCall('read_file')] },
        { kind: 'actions', text: ACTIONS_TEXT },
      ]),
    });

    assert.equal(out.steps[0]?.results?.[0]?.result.code, 'forbidden');
  });
});

// ── 流式事件协议 ────────────────────────────────────
//
// 这一组盯的是**事件的次数与顺序**，不是"有没有事件"。
// 上一轮的闪烁 bug 正是因为没人断言次数：turn_start 被每步发一次，
// 前端每步重置累积状态，表现为"思考出来又消失"。
//
// 教训：事件的语义（turn ⊃ step）必须被断言钉住，
// 否则词义会在代码和文档之间漂移。

test('★ 协议：turn_start 整轮只发一次，无论跑了几步', async () => {
  await withWorkspace(async (root) => {
    await writeFile(join(root, 'a.txt'), 'x');
    const b = new Broadcaster();
    const kinds: string[] = [];
    b.subscribe('c1', (e: BroadcastEvent) => kinds.push(e.kind));

    const out = await runToolLoop(context(), wake(), {
      agentId: 'a-1',
      registry: registryOf([readFileTool() as unknown as ToolDefinition]),
      workspaceRoot: root,
      modelConfig,
      persona: { name: 'a-1', description: 'x', abilities: [], boundaries: [] },
      maxSteps: 5,
      timeoutMs: 5000,
      signal: new AbortController().signal,
      broadcaster: b,
      conversationId: 'c1',
      turnId: 'turn-1',
      // 三步工具调用 + 一次收敛
      callModel: stubModel([
        { kind: 'call', calls: [toolCall('read_file')] },
        { kind: 'call', calls: [toolCall('read_file')] },
        { kind: 'call', calls: [toolCall('read_file')] },
        { kind: 'actions', text: ACTIONS_TEXT },
      ]),
    });

    await new Promise((r) => setTimeout(r, 50));

    assert.equal(out.kind, 'actions');
    const starts = kinds.filter((k) => k === 'turn_start');
    assert.equal(starts.length, 1, `turn_start 应整轮一次，实际 ${starts.length} 次`);

    // 每一步都有 step_start。
    // 脚本是 3 次工具调用 + 1 次收敛 = **4 次模型调用**，
    // 所以 step_start 是 4 次而不是 3 次——收敛那一步也是一步。
    const stepStarts = kinds.filter((k) => k === 'step_start');
    assert.equal(stepStarts.length, 4, `step_start 应每步一次，实际 ${stepStarts.length} 次`);
  });
});

test('★ 协议：turn_start 在第一个事件，turn_end 在最后', async () => {
  await withWorkspace(async (root) => {
    await writeFile(join(root, 'a.txt'), 'x');
    const b = new Broadcaster();
    const kinds: string[] = [];
    b.subscribe('c1', (e: BroadcastEvent) => kinds.push(e.kind));

    await runToolLoop(context(), wake(), {
      agentId: 'a-1',
      registry: registryOf([readFileTool() as unknown as ToolDefinition]),
      workspaceRoot: root,
      modelConfig,
      persona: { name: 'a-1', description: 'x', abilities: [], boundaries: [] },
      maxSteps: 5,
      timeoutMs: 5000,
      signal: new AbortController().signal,
      broadcaster: b,
      conversationId: 'c1',
      turnId: 'turn-1',
      callModel: stubModel([
        { kind: 'call', calls: [toolCall('read_file')] },
        { kind: 'actions', text: ACTIONS_TEXT },
      ]),
    });

    await new Promise((r) => setTimeout(r, 50));

    assert.equal(kinds[0], 'turn_start', '第一个事件必须是 turn_start');
    // ★ turn_end **不在 tool-loop 里发**。
    //
    // 原因：tool-loop 结束时消息还没落盘（落盘在后面的 runTurn 里）。
    // 如果那时就发 turn_end，前端会立刻拉取（拉不到）并清掉临时气泡，
    // 表现为「回复显示一点点然后整个消失」。
    // 正确位置是 worker 的 runtime.step() 返回之后——那时已落盘。
    assert.ok(!kinds.includes('turn_end'), 'tool-loop 不该发 turn_end，它由 worker 在落盘后发');
    // turn_start 不能在中间再出现
    assert.equal(kinds.indexOf('turn_start'), kinds.lastIndexOf('turn_start'), '不该重复出现');
  });
});

test('协议：事件都带 conversationId 与 turnId（前端据此过滤与归属）', async () => {
  await withWorkspace(async (root) => {
    await writeFile(join(root, 'a.txt'), 'x');
    const b = new Broadcaster();
    const events: Array<{ kind: string; conversationId: string; turnId: string }> = [];
    b.subscribe('c1', (e: BroadcastEvent) =>
      events.push({ kind: e.kind, conversationId: e.conversationId, turnId: e.turnId }),
    );

    await runToolLoop(context(), wake(), {
      agentId: 'a-1',
      registry: registryOf([readFileTool() as unknown as ToolDefinition]),
      workspaceRoot: root,
      modelConfig,
      persona: { name: 'a-1', description: 'x', abilities: [], boundaries: [] },
      maxSteps: 5,
      timeoutMs: 5000,
      signal: new AbortController().signal,
      broadcaster: b,
      conversationId: 'c1',
      turnId: 'turn-1',
      callModel: stubModel([{ kind: 'actions', text: ACTIONS_TEXT }]),
    });

    await new Promise((r) => setTimeout(r, 50));

    for (const e of events) {
      assert.equal(e.conversationId, 'c1', `${e.kind} 缺 conversationId`);
      assert.equal(e.turnId, 'turn-1', `${e.kind} 缺 turnId`);
    }
  });
});
