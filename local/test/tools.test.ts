/**
 * 工具层测试。
 *
 * 每条对应一条文档/参考项目的要求：
 *
 *   范式 §2.2 八要素        → 注册时校验（名字/描述/schema/timeout）
 *   范式 反模式 #3          → schemas() 只白名单 name/description/parameters
 *   DSH ToolRestriction     → 按 agent 过滤，allow ∩ !deny，deny 优先
 *   DSH pre-execute         → ask 无审批通道时降级为 deny（fail-closed）
 *   范式 §2.2 副作用三档    → 声明必须存在
 *   失败语义                → not_found / forbidden / invalid / transient 可区分
 *   工具是权限执行点        → 越界路径被 forbidden 挡住
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  ToolRegistry,
  executeTool,
  toModelSchemas,
  assertValidDefinition,
  assertSupportedSchema,
  validateAgainst,
  ToolArgsError,
  ToolOutputError,
  ToolError,
  type ToolDefinition,
  type ToolRunContext,
} from '../src/tools.js';
import { readFileTool, grepTool, listTool, readonlyTools } from '../src/tools-fs.js';

function ctxOf(root: string | null): ToolRunContext {
  return {
    agentId: 'a-1',
    signal: new AbortController().signal,
    workspaceRoot: root,
  };
}

async function withWorkspace(fn: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'jlc-tools-'));
  try {
    await fn(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

// ══════════════════════════════════════════════════
// 注册校验（范式 §2.2 八要素）
// ══════════════════════════════════════════════════

function minimalTool(over: Partial<ToolDefinition> = {}): ToolDefinition {
  return {
    name: 'noop',
    description: '什么都不做',
    parameters: { type: 'object', properties: {}, required: [] },
    output: { type: 'object', properties: {}, required: [] },
    permission: { workspace: 'none', requireApproval: false },
    idempotent: true,
    sideEffect: 'none',
    timeoutMs: 1000,
    failureCodes: ['invalid'],
    kind: 'other',
    isConcurrencySafe: () => true,
    async execute() {
      return {};
    },
    ...over,
  };
}

test('注册：缺名字/描述/非法 timeout 都被拒', () => {
  assert.throws(() => assertValidDefinition(minimalTool({ name: '' })), ToolArgsError);
  assert.throws(() => assertValidDefinition(minimalTool({ name: 'Bad-Name' })), ToolArgsError);
  assert.throws(() => assertValidDefinition(minimalTool({ description: ' ' })), ToolArgsError);
  assert.throws(() => assertValidDefinition(minimalTool({ timeoutMs: 0 })), ToolArgsError);
  assert.throws(() => assertValidDefinition(minimalTool({ timeoutMs: Number.POSITIVE_INFINITY })), ToolArgsError);
});

test('注册：参数根必须是 object', () => {
  assert.throws(
    () => assertValidDefinition(minimalTool({ parameters: { type: 'string' } })),
    /参数根必须是 object/,
  );
});

test('注册：重名被拒', () => {
  const r = new ToolRegistry();
  r.register(minimalTool());
  assert.throws(() => r.register(minimalTool()), /重名/);
});

test('schema：不支持的关键字被拒，不是"没强制就放行"', () => {
  assert.throws(
    () => assertSupportedSchema({ type: 'string', pattern: 'x' } as never),
    /不支持的 schema 关键字/,
  );
});

test('schema：required 里有未声明属性被拒', () => {
  assert.throws(
    () =>
      assertSupportedSchema({
        type: 'object',
        properties: { a: { type: 'string' } },
        required: ['b'],
      }),
    /未声明的属性/,
  );
});

// ══════════════════════════════════════════════════
// 给模型的投影（反模式 #3）
// ══════════════════════════════════════════════════

test('投影：只白名单 name/description/parameters，其余绝不进模型', () => {
  const schemas = toModelSchemas([readFileTool()]);
  assert.equal(schemas.length, 1);
  const s = schemas[0];
  assert.ok(s);
  assert.equal(s.type, 'function');
  assert.deepEqual(Object.keys(s.function).sort(), ['description', 'name', 'parameters']);

  const json = JSON.stringify(s);
  // 这些是"内核用"的元数据，模型不该看到
  for (const hidden of ['permission', 'sideEffect', 'timeoutMs', 'idempotent', 'failureCodes', 'isConcurrencySafe']) {
    assert.ok(!json.includes(hidden), `模型投影里不该出现 ${hidden}`);
  }
});

// ══════════════════════════════════════════════════
// 按 agent 过滤（DSH ToolRestriction）
// ══════════════════════════════════════════════════

test('过滤：allow 为空 = 不限制；deny 生效', () => {
  const r = new ToolRegistry();
  r.register(minimalTool({ name: 'a' }));
  r.register(minimalTool({ name: 'b' }));

  assert.equal(r.definitions().length, 2, '不设限制时全可见');

  r.restrict('agent-x', { deny: ['b'] });
  assert.deepEqual(r.definitions('agent-x').map((t) => t.name), ['a']);
});

test('过滤：allow 与 deny 冲突时 deny 优先', () => {
  const r = new ToolRegistry();
  r.register(minimalTool({ name: 'a' }));
  r.register(minimalTool({ name: 'b' }));
  r.restrict('agent-x', { allow: ['a', 'b'], deny: ['b'] });
  assert.deepEqual(r.definitions('agent-x').map((t) => t.name), ['a']);
});

test('过滤：两个 agent 的限制互不影响', () => {
  const r = new ToolRegistry();
  r.register(minimalTool({ name: 'a' }));
  r.register(minimalTool({ name: 'b' }));
  r.restrict('agent-1', { allow: ['a'] });
  r.restrict('agent-2', { allow: ['b'] });

  assert.deepEqual(r.definitions('agent-1').map((t) => t.name), ['a']);
  assert.deepEqual(r.definitions('agent-2').map((t) => t.name), ['b']);
  assert.equal(r.canUse('agent-1', 'b'), false);
});

// ══════════════════════════════════════════════════
// 执行与 fail-closed
// ══════════════════════════════════════════════════

test('执行：正常路径返回 ok + 值', async () => {
  const r = new ToolRegistry();
  r.register(minimalTool({ output: { type: 'object', properties: { v: { type: 'integer' } }, required: ['v'] },
    async execute() { return { v: 42 }; } }));

  const res = await executeTool(r, 'a-1', 'noop', {}, ctxOf(null));
  assert.equal(res.ok, true);
  assert.deepEqual(res.value, { v: 42 });
  assert.equal(res.code, null);
});

test('执行：不存在的工具 → unknown', async () => {
  const r = new ToolRegistry();
  const res = await executeTool(r, 'a-1', 'nope', {}, ctxOf(null));
  assert.equal(res.ok, false);
  assert.equal(res.code, 'unknown');
});

test('执行：agent 没有权限 → forbidden', async () => {
  const r = new ToolRegistry();
  r.register(minimalTool({ name: 'danger' }));
  r.restrict('a-weak', { deny: ['danger'] });

  const res = await executeTool(r, 'a-weak', 'danger', {}, ctxOf(null));
  assert.equal(res.ok, false);
  assert.equal(res.code, 'forbidden');
});

test('执行：参数不合法 → invalid，且执行体不被调用', async () => {
  let called = false;
  const r = new ToolRegistry();
  r.register(minimalTool({
    parameters: { type: 'object', properties: { n: { type: 'integer' } }, required: ['n'] },
    async execute() { called = true; return {}; },
  }));

  const res = await executeTool(r, 'a-1', 'noop', { n: 'not-a-number' }, ctxOf(null));
  assert.equal(res.ok, false);
  assert.equal(res.code, 'invalid');
  assert.equal(called, false, '参数不合法时不该执行');
});

test('★ 输出不合 output schema → output_invalid（与参数错区分开）', async () => {
  const r = new ToolRegistry();
  r.register(minimalTool({
    output: { type: 'object', properties: { v: { type: 'integer' } }, required: ['v'] },
    async execute() { return { v: 'wrong-type' }; },
  }));

  const res = await executeTool(r, 'a-1', 'noop', {}, ctxOf(null));
  assert.equal(res.ok, false);
  // 这是**工具实现的问题**，不是调用方参数的问题——两者必须能区分，
  // 否则上层只能靠文案字符串猜（这是 agent 读代码时指出的真问题）。
  assert.equal(res.code, 'output_invalid');
  assert.match(res.content, /应为 integer/);
});

test('执行：超时 → transient', async () => {
  const r = new ToolRegistry();
  r.register(minimalTool({
    timeoutMs: 20,
    async execute() {
      await new Promise((r2) => setTimeout(r2, 200));
      return {};
    },
  }));

  const res = await executeTool(r, 'a-1', 'noop', {}, ctxOf(null));
  assert.equal(res.ok, false);
  assert.equal(res.code, 'transient');
  assert.match(res.content, /超时/);
});

test('闸门：deny → forbidden，执行体不被调用', async () => {
  let called = false;
  const r = new ToolRegistry();
  r.register(minimalTool({ async execute() { called = true; return {}; } }));

  const res = await executeTool(r, 'a-1', 'noop', {}, ctxOf(null), {
    preExecute: () => ({ kind: 'deny', reason: '策略不允许' }),
  });
  assert.equal(res.code, 'forbidden');
  assert.equal(called, false);
});

test('★ fail-closed：ask 但没有审批通道 → deny（不是放行）', async () => {
  let called = false;
  const r = new ToolRegistry();
  r.register(minimalTool({ async execute() { called = true; return {}; } }));

  const res = await executeTool(r, 'a-1', 'noop', {}, ctxOf(null), {
    preExecute: () => ({ kind: 'ask', reason: '需要人确认' }),
    approvalAvailable: false,
  });

  assert.equal(res.ok, false);
  assert.equal(res.code, 'forbidden');
  assert.equal(called, false, '没有审批通道时绝不能执行');
  assert.match(res.content, /需要审批但没有审批通道/);
});

test('闸门：cancel → transient', async () => {
  const r = new ToolRegistry();
  r.register(minimalTool());
  const res = await executeTool(r, 'a-1', 'noop', {}, ctxOf(null), {
    preExecute: () => ({ kind: 'cancel' }),
  });
  assert.equal(res.code, 'transient');
});

test('截断：超长输出被截断并标注', async () => {
  const r = new ToolRegistry();
  r.register(minimalTool({
    output: { type: 'string' },
    async execute() { return 'x'.repeat(1000); },
  }));

  const res = await executeTool(r, 'a-1', 'noop', {}, ctxOf(null), { maxOutputChars: 100 });
  assert.equal(res.ok, true);
  assert.equal(res.truncated, true);
  assert.ok(res.content.length < 200);
  assert.match(res.content, /输出被截断/);
});

// ══════════════════════════════════════════════════
// 文件工具：权限边界
// ══════════════════════════════════════════════════

test('read_file：正常读，返回行范围', async () => {
  await withWorkspace(async (root) => {
    await writeFile(join(root, 'a.txt'), 'l1\nl2\nl3\n');
    const tool = readFileTool();
    const out = await tool.execute({ path: 'a.txt' }, ctxOf(root));

    assert.equal(out.path, 'a.txt');
    assert.equal(out.offset, 1);
    assert.deepEqual(out.lines.slice(0, 3), ['l1', 'l2', 'l3']);
    assert.ok(out.totalLines >= 3);
  });
});

test('read_file：offset/limit 分段读', async () => {
  await withWorkspace(async (root) => {
    await writeFile(join(root, 'b.txt'), Array.from({ length: 10 }, (_, i) => `line${i + 1}`).join('\n'));
    const tool = readFileTool();
    const out = await tool.execute({ path: 'b.txt', offset: 3, limit: 2 }, ctxOf(root));
    assert.deepEqual(out.lines, ['line3', 'line4']);
    assert.equal(out.hasMore, true);
  });
});

test('★ 权限边界：绝对路径被 forbidden', async () => {
  await withWorkspace(async (root) => {
    const tool = readFileTool();
    await assert.rejects(
      () => tool.execute({ path: 'C:\\Windows\\win.ini' }, ctxOf(root)),
      (e: unknown) => e instanceof ToolError && e.code === 'forbidden',
    );
    await assert.rejects(
      () => tool.execute({ path: '/etc/passwd' }, ctxOf(root)),
      (e: unknown) => e instanceof ToolError && e.code === 'forbidden',
    );
  });
});

test('★ 权限边界：../ 越界被 forbidden', async () => {
  await withWorkspace(async (root) => {
    await writeFile(join(root, 'ok.txt'), 'x');
    const tool = readFileTool();
    await assert.rejects(
      () => tool.execute({ path: '../outside.txt' }, ctxOf(root)),
      (e: unknown) => e instanceof ToolError && e.code === 'forbidden',
    );
    await assert.rejects(
      () => tool.execute({ path: 'a/../../x.txt' }, ctxOf(root)),
      (e: unknown) => e instanceof ToolError && e.code === 'forbidden',
    );
  });
});

test('★ 权限边界：没有工作区授权时一切读取都 forbidden', async () => {
  const tool = readFileTool();
  await assert.rejects(
    () => tool.execute({ path: 'a.txt' }, ctxOf(null)),
    (e: unknown) => e instanceof ToolError && e.code === 'forbidden',
  );
});

test('read_file：文件不存在 → not_found', async () => {
  await withWorkspace(async (root) => {
    const tool = readFileTool();
    await assert.rejects(
      () => tool.execute({ path: 'nope.txt' }, ctxOf(root)),
      (e: unknown) => e instanceof ToolError && e.code === 'not_found',
    );
  });
});

test('grep：能搜到并带行号', async () => {
  await withWorkspace(async (root) => {
    await writeFile(join(root, 'c.txt'), 'apple\nbanana\napricot\n');
    const tool = grepTool();
    const out = await tool.execute({ pattern: '^ap' }, ctxOf(root));
    assert.equal(out.matches.length, 2);
    assert.deepEqual(out.matches.map((m) => m.line), [1, 3]);
  });
});

test('grep：maxMatches 生效并标记 truncated', async () => {
  await withWorkspace(async (root) => {
    await writeFile(join(root, 'd.txt'), Array.from({ length: 100 }, () => 'hit').join('\n'));
    const out = await grepTool().execute({ pattern: 'hit', maxMatches: 5 }, ctxOf(root));
    assert.equal(out.matches.length, 5);
    assert.equal(out.truncated, true);
  });
});

test('grep：非法正则 → invalid', async () => {
  await withWorkspace(async (root) => {
    await assert.rejects(
      () => grepTool().execute({ pattern: '[unclosed' }, ctxOf(root)),
      (e: unknown) => e instanceof ToolError && e.code === 'invalid',
    );
  });
});

test('grep：跳过 node_modules 与 .git', async () => {
  await withWorkspace(async (root) => {
    await mkdir(join(root, 'node_modules'), { recursive: true });
    await writeFile(join(root, 'node_modules', 'x.txt'), 'needle');
    await writeFile(join(root, 'y.txt'), 'needle');
    const out = await grepTool().execute({ pattern: 'needle' }, ctxOf(root));
    assert.deepEqual(out.matches.map((m) => m.path), ['y.txt']);
  });
});

test('list：列一层，区分 file/dir', async () => {
  await withWorkspace(async (root) => {
    await writeFile(join(root, 'f.txt'), 'x');
    await mkdir(join(root, 'sub'));
    const out = await listTool().execute({}, ctxOf(root));
    const names = out.entries.map((e) => e.name).sort();
    assert.deepEqual(names, ['f.txt', 'sub']);
    assert.equal(out.entries.find((e) => e.name === 'sub')?.kind, 'dir');
  });
});

test('★ list 的输出能过自己的 output schema（目录没有 size）', async () => {
  await withWorkspace(async (root) => {
    await writeFile(join(root, 'f.txt'), 'x');
    await mkdir(join(root, 'sub'));
    const tool = listTool();
    const out = await tool.execute({}, ctxOf(root));

    // 目录条目不该带 size（null 会让 output schema 校验失败 → output_invalid）。
    // 这是实测踩到的真 bug：agent 调 list 得到 output_invalid。
    const dir = out.entries.find((e) => e.kind === 'dir');
    assert.ok(dir !== undefined);
    assert.equal('size' in dir, false, '目录不应有 size 字段');

    // 并且整份输出要能过 schema
    const r = new ToolRegistry();
    r.register(tool as never);
    const res = await executeTool(r, 'a-1', 'list', {}, ctxOf(root));
    assert.equal(res.ok, true, `实际：${res.code} ${res.content}`);
    assert.equal(res.code, null);
  });
});

test('list：recursive 能进子目录', async () => {
  await withWorkspace(async (root) => {
    await mkdir(join(root, 'sub'));
    await writeFile(join(root, 'sub', 'inner.txt'), 'x');
    const out = await listTool().execute({ recursive: true }, ctxOf(root));
    assert.ok(out.entries.some((e) => e.name === 'sub/inner.txt'));
  });
});

// ══════════════════════════════════════════════════
// 端到端：注册 + 过滤 + 执行
// ══════════════════════════════════════════════════

test('端到端：给 agent 只开 read_file，grep 被 forbidden', async () => {
  await withWorkspace(async (root) => {
    await writeFile(join(root, 'e.txt'), 'hello');
    const r = new ToolRegistry();
    for (const t of readonlyTools()) r.register(t);
    r.restrict('a-weak', { allow: ['read_file'] });

    const ok = await executeTool(r, 'a-weak', 'read_file', { path: 'e.txt' }, ctxOf(root));
    assert.equal(ok.ok, true);

    const denied = await executeTool(r, 'a-weak', 'grep', { pattern: 'x' }, ctxOf(root));
    assert.equal(denied.code, 'forbidden');
  });
});

test('端到端：给它们的 model schema 只有三个白名单字段', () => {
  const schemas = toModelSchemas(readonlyTools());
  assert.equal(schemas.length, 3);
  for (const s of schemas) {
    assert.deepEqual(Object.keys(s.function).sort(), ['description', 'name', 'parameters']);
  }
});

// ══════════════════════════════════════════════════
// schema 校验器自身
// ══════════════════════════════════════════════════

test('validateAgainst：各类类型都能正确判定', () => {
  assert.doesNotThrow(() => validateAgainst({ type: 'string' }, 'x'));
  assert.throws(() => validateAgainst({ type: 'string' }, 1), ToolArgsError);
  assert.doesNotThrow(() => validateAgainst({ type: 'integer' }, 3));
  assert.throws(() => validateAgainst({ type: 'integer' }, 3.5), ToolArgsError);
  assert.doesNotThrow(() => validateAgainst({ type: 'boolean' }, false));
  assert.doesNotThrow(() =>
    validateAgainst({ type: 'array', items: { type: 'string' } }, ['a', 'b']),
  );
  assert.throws(() =>
    validateAgainst({ type: 'array', items: { type: 'string' } }, ['a', 2]),
  );
  assert.doesNotThrow(() => validateAgainst({ type: 'string', enum: ['a', 'b'] }, 'a'));
  assert.throws(() => validateAgainst({ type: 'string', enum: ['a', 'b'] }, 'c'));
});

test('validateAgainst：输出校验用 ToolOutputError 而不是 ToolArgsError', () => {
  assert.throws(
    () => validateAgainst({ type: 'string' }, 1, '$', ToolOutputError),
    ToolOutputError,
  );
});
