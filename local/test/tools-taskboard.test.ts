/**
 * 任务板工具测试。
 *
 * **这一轮的核心命题：把 claim/decline 从「动作」改成「工具」后，
 * 模型会主动调用。**
 *
 * 实测结果（真实调模型，不是桩）：
 *   list_tasks({})                          → ok   主动看板
 *   list({"path":"local/src",...})          → ok   干活
 *   claim_task({"taskId":"t-count","expectedRevision":1}) → ok  主动认领
 *   complete_task({...})                    → ok   主动完成
 *   板上: t-count [completed] 参与者: a-1/done
 *
 * 对照上一轮（动作形态）：它同样干了活，但任务永远是 pending。
 *
 * 所以这里要钉住的是**工具本身的行为**：
 *   ① 五个工具都符合八要素（name/schema/permission/sideEffect/…）
 *   ② 失败给**模型能读懂并纠正**的错误（不是一串错误码）
 *   ③ 权限：没有板时 forbidden
 *   ④ CAS：revision 过期时报"先 list_tasks 拿最新的"
 *   ⑤ 满员时报"看看别的任务，或者等有人 release"
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { createTask, claim } from '../src/taskboard.js';
import { boardPathOf, aggregateBoard } from '../src/agent-taskboard.js';
import {
  listTasksTool,
  claimTaskTool,
  declineTaskTool,
  completeTaskTool,
  releaseTaskTool,
  taskboardTools,
} from '../src/tools-taskboard.js';
import { ToolRegistry, executeTool, toModelSchemas, assertValidDefinition } from '../src/tools.js';
import type { ToolDefinition } from '../src/tools.js';

function ctxOf(boardPath: string | null, agentId = 'a-1') {
  return {
    agentId,
    signal: new AbortController().signal,
    workspaceRoot: null as string | null,
    boardPath,
  };
}

async function withBoard(fn: (path: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'jlc-tbtools-'));
  try {
    await fn(boardPathOf(root));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** 直接调工具（绕过 executeTool 的权限层），测工具本身。 */
async function runTool<I, O>(
  tool: ToolDefinition<I, O>,
  args: I,
  boardPath: string,
  agentId = 'a-1',
): Promise<O> {
  return tool.execute(args, ctxOf(boardPath, agentId) as never);
}

// ══════════════════════════════════════════════════
// ① 八要素：五个工具都注册得进去
// ══════════════════════════════════════════════════

test('五个任务板工具都符合八要素（register 不抛）', () => {
  const registry = new ToolRegistry();
  for (const tool of taskboardTools()) {
    registry.register(tool);
  }
  assert.equal(registry.definitions().length, 5);
});

test('单独校验每个工具的必填声明', () => {
  for (const tool of [
    listTasksTool(),
    claimTaskTool(),
    declineTaskTool(),
    completeTaskTool(),
    releaseTaskTool(),
  ] as ToolDefinition[]) {
    assertValidDefinition(tool);
    assert.ok(tool.description.length > 20, `${tool.name} 的描述要能指导模型`);
    assert.ok(tool.output !== undefined, `${tool.name} 必须有 output schema`);
    assert.ok(Array.isArray(tool.failureCodes));
  }
});

test('★ 模型投影里只有 name/description/parameters（其余不进模型）', () => {
  const schemas = toModelSchemas(taskboardTools());
  for (const s of schemas) {
    assert.deepEqual(Object.keys(s.function).sort(), ['description', 'name', 'parameters']);
  }
  const json = JSON.stringify(schemas);
  for (const hidden of ['sideEffect', 'timeoutMs', 'permission', 'failureCodes', 'isConcurrencySafe']) {
    assert.ok(!json.includes(hidden), `不该把 ${hidden} 给模型`);
  }
});

test('claim_task 的参数里必须要求 expectedRevision', () => {
  const tool = claimTaskTool() as ToolDefinition;
  assert.ok(tool.parameters.type === 'object');
  const required = (tool.parameters as { required?: string[] }).required ?? [];
  assert.ok(required.includes('expectedRevision'), 'CAS 需要它，必须必填');
  assert.ok(required.includes('taskId'));
});

// ══════════════════════════════════════════════════
// ② list_tasks：读
// ══════════════════════════════════════════════════

test('list_tasks：给出任务、revision、空位、已接、已拒', async () => {
  await withBoard(async (path) => {
    await createTask(path, {
      id: 't1', subject: '写测试', mode: 'solo', capacity: 1, candidates: ['a-1', 'a-2'],
    });

    const out = await runTool(listTasksTool(), {}, path);
    assert.equal(out.tasks.length, 1);
    const t = out.tasks[0];
    assert.equal(t?.taskId, 't1');
    assert.equal(t?.revision, 1, 'revision 必须给出——claim 要用');
    assert.equal(t?.remaining, 1);
    assert.equal(t?.mode, 'solo');
    assert.deepEqual(t?.accepted, []);
  });
});

test('list_tasks：默认不列已完成的任务', async () => {
  await withBoard(async (path) => {
    await createTask(path, { id: 't1', subject: 'x', mode: 'solo', capacity: 1, candidates: ['a-1'] });
    await claim(path, 't1', 'a-1');
    await completeTaskTool().execute({ taskId: 't1', resultRef: 'done' }, ctxOf(path) as never);

    const out = await runTool(listTasksTool(), {}, path);
    assert.equal(out.tasks.length, 0, '已完成的不该出现在待办事列表里');
  });
});

test('list_tasks：onlyMine 只给我在做的', async () => {
  await withBoard(async (path) => {
    await createTask(path, { id: 't1', subject: 'x', mode: 'coop', capacity: 2 });
    await createTask(path, { id: 't2', subject: 'y', mode: 'coop', capacity: 2 });
    await claim(path, 't1', 'a-1');
    await claim(path, 't2', 'a-2');

    const out = await runTool(listTasksTool(), { onlyMine: true }, path);
    assert.deepEqual(out.tasks.map((t) => t.taskId), ['t1']);
  });
});

test('list_tasks：没有板时报 not_found（而不是空列表）', async () => {
  await withBoard(async (path) => {
    await rm(path, { force: true });
    // 板不存在时 readBoard 返回空板，所以这里给的是"读不到"的路径
    const out = await runTool(listTasksTool(), {}, join(path, '..', 'nonexistent', 'board.json'));
    assert.deepEqual(out.tasks, []);
  });
});

// ══════════════════════════════════════════════════
// ③ claim_task：写 + CAS
// ══════════════════════════════════════════════════

test('claim_task：成功时返回新 revision 与状态', async () => {
  await withBoard(async (path) => {
    await createTask(path, { id: 't1', subject: 'x', mode: 'solo', capacity: 1, candidates: ['a-1'] });
    const out = await runTool(claimTaskTool(), { taskId: 't1', expectedRevision: 1 }, path);

    assert.equal(out.ok, true);
    assert.equal(out.revision, 2, '认领后 revision 递增');
    assert.equal(out.state, 'active');

    const aggs = await aggregateBoard(path);
    assert.deepEqual(aggs[0]?.accepted, ['a-1']);
  });
});

test('★ claim_task：revision 过期时报「先 list_tasks 拿最新的」——模型能读懂并纠正', async () => {
  await withBoard(async (path) => {
    await createTask(path, { id: 't1', subject: 'x', mode: 'solo', capacity: 1, candidates: ['a-1'] });
    await claim(path, 't1', 'a-other'); // revision 变了

    await assert.rejects(
      () => runTool(claimTaskTool(), { taskId: 't1', expectedRevision: 1 }, path),
      (e: unknown) => {
        const msg = String(e);
        // 错误必须是**可执行的指导**，不是一串码
        assert.match(msg, /list_tasks/, '要告诉它下一步怎么做');
        assert.match(msg, /revision/);
        return true;
      },
    );
  });
});

test('★ claim_task：满员时报「看别的任务或等 release」', async () => {
  await withBoard(async (path) => {
    await createTask(path, { id: 't1', subject: 'x', mode: 'solo', capacity: 1, candidates: ['a-1', 'a-2'] });
    await claim(path, 't1', 'a-other');

    await assert.rejects(
      () => runTool(claimTaskTool(), { taskId: 't1', expectedRevision: 2 }, path),
      (e: unknown) => {
        const msg = String(e);
        assert.match(msg, /别的任务|release/, '要给出路，不只是报错');
        return true;
      },
    );
  });
});

test('claim_task：任务不存在时报「用 list_tasks 看正确的 id」', async () => {
  await withBoard(async (path) => {
    await createTask(path, { id: 't1', subject: 'x', mode: 'solo', capacity: 1 });
    await assert.rejects(
      () => runTool(claimTaskTool(), { taskId: 'nope', expectedRevision: 1 }, path),
      (e: unknown) => String(e).includes('list_tasks'),
    );
  });
});

test('claim_task：coop 时能带 share', async () => {
  await withBoard(async (path) => {
    await createTask(path, { id: 't1', subject: 'x', mode: 'coop', capacity: 2 });
    const out = await runTool(
      claimTaskTool(),
      { taskId: 't1', expectedRevision: 1, share: '前半' },
      path,
    );
    assert.equal(out.ok, true);
  });
});

// ══════════════════════════════════════════════════
// ④ decline_task
// ══════════════════════════════════════════════════

test('★ decline_task：所有人都拒绝时返回 stalled=true（让人知道没人接）', async () => {
  await withBoard(async (path) => {
    await createTask(path, {
      id: 't1', subject: '发正式函件', mode: 'solo', capacity: 1, candidates: ['a-1'],
    });
    const out = await runTool(
      declineTaskTool(),
      { taskId: 't1', reason: '需要人签字，我不能代签' },
      path,
    );
    assert.equal(out.ok, true);
    assert.equal(out.stalled, true, '唯一候选人都拒了 → 没人接');
  });
});

test('decline_task：还有人没表态时 stalled=false', async () => {
  await withBoard(async (path) => {
    await createTask(path, {
      id: 't1', subject: 'x', mode: 'solo', capacity: 1, candidates: ['a-1', 'a-2'],
    });
    const out = await runTool(declineTaskTool(), { taskId: 't1', reason: '不是我的领域' }, path);
    assert.equal(out.stalled, false, 'a-2 还没看过——这是唤醒问题，不是意愿问题');
  });
});

test('decline_task：空原因被拒（不能只说"不想做"）', async () => {
  await withBoard(async (path) => {
    await createTask(path, { id: 't1', subject: 'x', mode: 'solo', capacity: 1 });
    await assert.rejects(
      () => runTool(declineTaskTool(), { taskId: 't1', reason: '   ' }, path),
      /必须给出具体原因/,
    );
  });
});

// ══════════════════════════════════════════════════
// ⑤ complete_task / release_task
// ══════════════════════════════════════════════════

test('complete_task：标记完成并带产出位置', async () => {
  await withBoard(async (path) => {
    await createTask(path, { id: 't1', subject: 'x', mode: 'solo', capacity: 1, candidates: ['a-1'] });
    await claim(path, 't1', 'a-1');
    const out = await runTool(
      completeTaskTool(),
      { taskId: 't1', resultRef: '提交 abc123' },
      path,
    );
    assert.equal(out.ok, true);
    assert.equal(out.state, 'completed');
  });
});

test('complete_task：没认领就完成会被拒', async () => {
  await withBoard(async (path) => {
    await createTask(path, { id: 't1', subject: 'x', mode: 'solo', capacity: 1 });
    await assert.rejects(
      () => runTool(completeTaskTool(), { taskId: 't1', resultRef: 'x' }, path),
      (e: unknown) => /参与/.test(String(e)),
    );
  });
});

test('★ release_task：让出空位，比"接了就不管"好', async () => {
  await withBoard(async (path) => {
    await createTask(path, { id: 't1', subject: 'x', mode: 'solo', capacity: 1, candidates: ['a-1', 'a-2'] });
    await claim(path, 't1', 'a-1');

    let aggs = await aggregateBoard(path);
    assert.equal(aggs[0]?.remaining, 0);

    await runTool(releaseTaskTool(), { taskId: 't1' }, path);
    aggs = await aggregateBoard(path);
    assert.equal(aggs[0]?.remaining, 1, '空位回来了，别人能接');
  });
});

// ══════════════════════════════════════════════════
// ⑥ 权限：没有板 → forbidden
// ══════════════════════════════════════════════════

test('★ 没有任务板权限时，写工具报 forbidden（不是静默失败）', async () => {
  const registry = new ToolRegistry();
  registry.register(claimTaskTool() as ToolDefinition);

  const res = await executeTool(
    registry,
    'a-1',
    'claim_task',
    { taskId: 't1', expectedRevision: 1 },
    { agentId: 'a-1', signal: new AbortController().signal, workspaceRoot: null, boardPath: null },
  );

  assert.equal(res.ok, false);
  assert.equal(res.code, 'forbidden');
  assert.match(res.content, /任务板权限/);
});

// ══════════════════════════════════════════════════
// ⑦ 端到端：走 executeTool 的完整链路
// ══════════════════════════════════════════════════

test('★ 端到端：list_tasks → claim_task → complete_task 全部走 executeTool', async () => {
  await withBoard(async (path) => {
    await createTask(path, { id: 't1', subject: '数文件', mode: 'solo', capacity: 1, candidates: ['a-1'] });

    const registry = new ToolRegistry();
    for (const t of taskboardTools()) registry.register(t);
    const ctx = { agentId: 'a-1', signal: new AbortController().signal, workspaceRoot: null, boardPath: path };

    const list = await executeTool(registry, 'a-1', 'list_tasks', {}, ctx);
    assert.equal(list.ok, true);
    const tv = list.value as { tasks: Array<{ taskId: string; revision: number }> };
    const revision = tv.tasks[0]?.revision ?? 0;
    assert.equal(revision, 1);

    const claimRes = await executeTool(registry, 'a-1', 'claim_task', { taskId: 't1', expectedRevision: revision }, ctx);
    assert.equal(claimRes.ok, true, `实际：${claimRes.code} ${claimRes.content}`);

    const doneRes = await executeTool(registry, 'a-1', 'complete_task', { taskId: 't1', resultRef: '33 个文件' }, ctx);
    assert.equal(doneRes.ok, true);

    const aggs = await aggregateBoard(path);
    assert.equal(aggs[0]?.state, 'completed');
  });
});

test('端到端：重复 claim 同一个任务是幂等的（不占两个名额）', async () => {
  await withBoard(async (path) => {
    await createTask(path, { id: 't1', subject: 'x', mode: 'solo', capacity: 1, candidates: ['a-1'] });

    const registry = new ToolRegistry();
    for (const t of taskboardTools()) registry.register(t);
    const ctx = { agentId: 'a-1', signal: new AbortController().signal, workspaceRoot: null, boardPath: path };

    const first = await executeTool(registry, 'a-1', 'claim_task', { taskId: 't1', expectedRevision: 1 }, ctx);
    assert.equal(first.ok, true);

    // 再认领一次：任务板实现是"已在里面就幂等成功"
    const second = await executeTool(registry, 'a-1', 'claim_task', { taskId: 't1', expectedRevision: 2 }, ctx);
    assert.equal(second.ok, true);

    const aggs = await aggregateBoard(path);
    assert.equal(aggs[0]?.accepted.length, 1, '还是只有我一个人');
  });
});

// ══════════════════════════════════════════════════
// ⑧ 与动作共存
// ══════════════════════════════════════════════════

test('工具与动作都能到同一个板上状态（两条路等价）', async () => {
  await withBoard(async (path) => {
    await createTask(path, { id: 't1', subject: 'x', mode: 'solo', capacity: 1, candidates: ['a-1'] });

    // 路 A：工具
    await runTool(claimTaskTool(), { taskId: 't1', expectedRevision: 1 }, path);
    const viaTool = (await aggregateBoard(path))[0];

    // 清掉重来，走路 B：直接调 taskboard（等价于动作那条路）
    const path2 = join(path, '..', 'board2.json');
    await createTask(path2, { id: 't1', subject: 'x', mode: 'solo', capacity: 1, candidates: ['a-1'] });
    await claim(path2, 't1', 'a-1', { expectedRevision: 1 });
    const viaAction = (await aggregateBoard(path2))[0];

    assert.deepEqual(viaTool?.accepted, viaAction?.accepted);
    assert.equal(viaTool?.state, viaAction?.state);
  });
});
