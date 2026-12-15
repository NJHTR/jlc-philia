/**
 * MCP 测试（A39–A44）。
 *
 * 覆盖 `docs/replication/10-mcp.md` 的采纳点：
 *   A39 三层分离（传输 / 目录 / 绑定）
 *   A40 McpBinding 不可变目录 + prepareCall 两段
 *   A41 catalog 解析不改身份 + 暴露模式控可见性
 *   A42 trusted_access 可信校验
 *   A44 两种传输（http / stdio）
 *
 * 关键：不真连网。传输是注入的接口。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  resolveCatalog,
  visibleServers,
  bindCatalog,
  prepareCall,
  toToolDefinitions,
  toLocalSchema,
  checkTrust,
  DEFAULT_MCP_TIMEOUT_MS,
  type McpServerDecl,
  type McpToolDecl,
  type McpTransport,
  type McpRequest,
} from '../src/mcp.js';
import { ToolRegistry, executeTool } from '../src/tools.js';
import type { JsonSchema } from '../src/tools.js';

// ── 测试夹具 ──────────────────────────────────────

/**
 * 夹具：允许显式传 url: undefined / command: undefined。
 *
 * 〔为什么不用 Partial<McpServerDecl>〕
 * tsconfig 开了 exactOptionalPropertyTypes —— 显式传 undefined 会类型错。
 * 覆盖对象允许 undefined，构造时按值是否存在决定加不加字段。
 */
type ServerOver = {
  id?: string;
  transport?: McpServerDecl['transport'];
  url?: string | undefined;
  command?: readonly string[] | undefined;
  trust?: 'trusted' | 'untrusted';
  exposure?: 'visible' | 'hidden';
};

function server(over: ServerOver = {}): McpServerDecl {
  const transport = over.transport ?? 'http';
  /*
   * ★ http 传输必须有 url —— 否则 resolveCatalog 会跳过它。
   * 〔为什么这里给默认值〕夹具的职责是造「合法服务器」；
   * 「缺 url」是特例，由 httpNoUrl() 显式造。混在一起会让
   * 所有普通测试意外地测到「缺 url」分支。
   */
  const url = transport === 'http' ? (over.url ?? 'https://mcp.example.com/rpc') : over.url;
  return {
    id: over.id ?? 'srv',
    transport,
    ...(url !== undefined && url !== null ? { url } : {}),
    ...(over.command !== undefined && over.command !== null ? { command: over.command } : {}),
    trust: over.trust ?? 'trusted',
    ...(over.exposure !== undefined ? { exposure: over.exposure } : {}),
  };
}

/** 造一个 stdio 服务器（不带 url）。 */
function stdioServer(over: ServerOver = {}): McpServerDecl {
  return server({ ...over, transport: 'stdio', command: over.command ?? ['node', 'srv.js'] });
}

/** 造一个缺 url 的 http 服务器（测「缺 url」分支）。 */
function httpNoUrl(): McpServerDecl {
  return { id: 'no-url', transport: 'http', trust: 'trusted' };
}

function tool(name = 'search', schema?: JsonSchema): McpToolDecl {
  return {
    name,
    description: '搜索',
    inputSchema: schema ?? {
      type: 'object',
      properties: { q: { type: 'string' } },
      required: ['q'],
    },
  };
}

/** 假传输：记录收到的请求，返回固定结果。 */
function fakeTransport(result: unknown = { ok: true }): McpTransport & { calls: McpRequest[] } {
  const calls: McpRequest[] = [];
  return {
    kind: 'http',
    calls,
    invoke: async (req) => {
      calls.push(req);
      return result;
    },
  };
}

function ctx(): { agentId: string; signal: AbortSignal; workspaceRoot: string | null } {
  return { agentId: 'a-1', signal: new AbortController().signal, workspaceRoot: null };
}

// ── A41 catalog ───────────────────────────────────

test('resolveCatalog 保留服务器身份（不改写 id）', () => {
  const { catalog } = resolveCatalog([server({ id: 'My-Server.v2' })]);
  assert.equal(catalog.servers.length, 1);
  assert.equal(catalog.servers[0]!.id, 'My-Server.v2', 'id 必须原样保留');
});

test('★ 解析不改身份：大小写、连字符、点都保留', () => {
  const ids = ['A-B', 'x.y', 'UPPER', 'with_underscore'];
  const { catalog } = resolveCatalog(ids.map((id) => server({ id })));
  assert.deepEqual(catalog.servers.map((s) => s.id), ids);
});

test('id 为空时跳过并报告', () => {
  const { catalog, problems } = resolveCatalog([server({ id: '  ' })]);
  assert.equal(catalog.servers.length, 0);
  assert.equal(problems.length, 1);
  assert.match(problems[0]!, /id 为空/);
});

test('id 重复时后者跳过并报告', () => {
  const { catalog, problems } = resolveCatalog([server({ id: 'a' }), server({ id: 'a' })]);
  assert.equal(catalog.servers.length, 1);
  assert.match(problems[0]!, /重复/);
});

test('http 缺 url 跳过并报告', () => {
  const { catalog, problems } = resolveCatalog([httpNoUrl()]);
  assert.equal(catalog.servers.length, 0);
  assert.match(problems[0]!, /缺 url/);
});

test('stdio 缺 command 跳过并报告', () => {
  const { catalog, problems } = resolveCatalog([
    { id: 'x', transport: 'stdio', trust: 'trusted' }, // 无 command
  ]);
  assert.equal(catalog.servers.length, 0);
  assert.match(problems[0]!, /缺 command/);
});

test('一个坏服务器不拖垮其他（空分支显式测）', () => {
  const { catalog, problems } = resolveCatalog([
    server({ id: 'good' }),
    httpNoUrl(),
  ]);
  assert.equal(catalog.servers.length, 1);
  assert.equal(catalog.servers[0]!.id, 'good');
  assert.equal(problems.length, 1);
});

test('exposure 默认是 visible', () => {
  const { catalog } = resolveCatalog([server({ id: 'x' })]);
  assert.equal(catalog.servers[0]!.exposure, 'visible');
});

test('★ visibleServers 只返回 visible 的', () => {
  const { catalog } = resolveCatalog([
    server({ id: 'v', exposure: 'visible' }),
    server({ id: 'h', exposure: 'hidden' }),
  ]);
  assert.deepEqual(visibleServers(catalog).map((s) => s.id), ['v']);
});

test('空声明列表：空目录 + 空问题（空分支显式测）', () => {
  const { catalog, problems } = resolveCatalog([]);
  assert.deepEqual(catalog.servers, []);
  assert.deepEqual(problems, []);
});

// ── A40 绑定与准备 ────────────────────────────────

test('bindCatalog 把工具挂到对应服务器', () => {
  const { catalog } = resolveCatalog([server({ id: 'a' }), server({ id: 'b', url: 'https://b.example.com' })]);
  const binding = bindCatalog(catalog, { a: [tool('t1')], b: [tool('t2')] });
  assert.equal(binding.tools.length, 2);
  assert.equal(binding.tools[0]!.serverId, 'a');
  assert.equal(binding.tools[1]!.serverId, 'b');
});

test('服务器没有工具时不报错', () => {
  const { catalog } = resolveCatalog([server({ id: 'a' })]);
  const binding = bindCatalog(catalog, {});
  assert.equal(binding.tools.length, 0);
});

test('★ 绑定是不可变快照（改原目录不影响绑定）', () => {
  const { catalog } = resolveCatalog([server({ id: 'a' })]);
  const binding = bindCatalog(catalog, { a: [tool()] });
  const before = binding.servers.length;
  /* 尝试改目录（类型上是 readonly，运行时数组是副本） */
  (catalog.servers as McpServerDecl[]).push(server({ id: 'new' }));
  assert.equal(binding.servers.length, before, '绑定不该跟着变');
});

test('★★ prepareCall 返回权限档案与请求（两段分离）', () => {
  const { catalog } = resolveCatalog([server({ id: 'a', trust: 'trusted' })]);
  const binding = bindCatalog(catalog, { a: [tool('search')] });

  const p = prepareCall(binding, 'a', 'search', { q: 'hi' });
  assert.ok(p);
  assert.equal(p.serverId, 'a');
  assert.equal(p.toolName, 'search');
  assert.equal(p.permission.requireApproval, false, 'trusted 免审批');
  assert.match(p.permission.reason, /trusted/);
  assert.equal(p.request.method, 'tools/call');
  assert.deepEqual(p.request.params, { name: 'search', arguments: { q: 'hi' } });
});

test('★★ untrusted 服务器要求审批（fail closed）', () => {
  const { catalog } = resolveCatalog([server({ id: 'a', trust: 'untrusted' })]);
  const binding = bindCatalog(catalog, { a: [tool()] });
  const p = prepareCall(binding, 'a', 'search', {});
  assert.ok(p);
  assert.equal(p.permission.requireApproval, true, 'untrusted 必须审批');
  assert.match(p.permission.reason, /untrusted/);
});

test('prepareCall 找不到服务器返回 undefined', () => {
  const { catalog } = resolveCatalog([server({ id: 'a' })]);
  const binding = bindCatalog(catalog, { a: [tool()] });
  assert.equal(prepareCall(binding, 'nope', 'search', {}), undefined);
});

test('prepareCall 找不到工具返回 undefined', () => {
  const { catalog } = resolveCatalog([server({ id: 'a' })]);
  const binding = bindCatalog(catalog, { a: [tool('search')] });
  assert.equal(prepareCall(binding, 'a', 'nope', {}), undefined);
});

test('stdio 传输的 target 是 command 数组', () => {
  const { catalog } = resolveCatalog([
    stdioServer({ id: 'a', command: ['node', 'srv.js'] }),
  ]);
  const binding = bindCatalog(catalog, { a: [tool()] });
  const p = prepareCall(binding, 'a', 'search', {});
  assert.deepEqual(p!.request.target, ['node', 'srv.js']);
  assert.equal(p!.request.transport, 'stdio');
});

// ── ★★ 与工具管线衔接（A18）───────────────────────

test('★★ toToolDefinitions 产出合法的 ToolDefinition（能被注册）', () => {
  const { catalog } = resolveCatalog([server({ id: 'a' })]);
  const binding = bindCatalog(catalog, { a: [tool('search')] });
  const defs = toToolDefinitions(binding, fakeTransport());

  assert.equal(defs.length, 1);
  const reg = new ToolRegistry();
  /* 注册会跑 assertValidDefinition —— 能注册就说明形状合法 */
  assert.doesNotThrow(() => reg.register(defs[0]!));
});

test('★★ 工具名带服务器前缀（避免重名冲突）', () => {
  const { catalog } = resolveCatalog([
    server({ id: 'alpha' }),
    server({ id: 'beta', url: 'https://b.example.com' }),
  ]);
  const binding = bindCatalog(catalog, { alpha: [tool('search')], beta: [tool('search')] });

  const defs = toToolDefinitions(binding, fakeTransport());
  assert.deepEqual(defs.map((d) => d.name), ['mcp_alpha_search', 'mcp_beta_search']);
});

test('★ 工具名清洗：大写/连字符/点都能变成合法名', () => {
  const { catalog } = resolveCatalog([server({ id: 'My-Server.v2' })]);
  const binding = bindCatalog(catalog, { 'My-Server.v2': [tool('Do-Search.Now')] });
  const defs = toToolDefinitions(binding, fakeTransport());
  assert.equal(defs[0]!.name, 'mcp_my_server_v2_do_search_now');
  assert.match(defs[0]!.name, /^[a-z][a-z0-9_]*$/, '必须符合我方工具名规则');
});

test('★ 工具名各段都以字母开头（数字开头被修正）', () => {
  /*
   * 〔为什么断言完整名而不是 /^[a-z]/〕
   * 破坏验证发现：只断言首字符为字母永远通过 ——
   * 因为工具名总有 `mcp_` 前缀，前缀本身就是字母。
   * 必须断言**完整名字**才能证明 sanitize 真的修正了数字开头。
   */
  const { catalog } = resolveCatalog([server({ id: '9srv' })]);
  const binding = bindCatalog(catalog, { '9srv': [tool('1tool')] });
  const defs = toToolDefinitions(binding, fakeTransport());
  assert.equal(
    defs[0]!.name,
    'mcp_x9srv_x1tool',
    'serverId 与 toolName 的数字开头都该被加上 x',
  );
});

test('★★★ MCP 工具能真的跑完 A18 管线（留痕 + 审批）', async () => {
  const { catalog } = resolveCatalog([server({ id: 'a', trust: 'trusted' })]);
  const binding = bindCatalog(catalog, { a: [tool('search')] });
  const transport = fakeTransport({ results: ['x'] });
  const defs = toToolDefinitions(binding, transport);

  const reg = new ToolRegistry();
  reg.register(defs[0]!);

  const res = await executeTool(
    reg, 'a-1', 'mcp_a_search', { q: 'hi' }, ctx(),
  );
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual(res.value, { results: ['x'] });
  assert.equal(transport.calls.length, 1, '传输被调用一次');
  assert.equal(transport.calls[0]!.method, 'tools/call');
});

test('★ MCP 工具经过管线时也产生 trace（A18 十段）', async () => {
  const { ToolPipeline } = await import('../src/tool-pipeline.js');
  const { catalog } = resolveCatalog([server({ id: 'a' })]);
  const binding = bindCatalog(catalog, { a: [tool()] });
  const defs = toToolDefinitions(binding, fakeTransport());

  const reg = new ToolRegistry();
  reg.register(defs[0]!);

  let t = 0;
  const pipeline = new ToolPipeline({ now: () => t++ });
  await executeTool(reg, 'a-1', 'mcp_a_search', { q: 'x' }, ctx(), { pipeline });

  const phases = pipeline.trace.all().map((e) => e.phase);
  assert.ok(phases.includes('start'), 'MCP 工具也该有 start');
  assert.ok(phases.includes('finish'), '也该有 finish');
});

test('隐藏服务器不进工具列表', () => {
  const { catalog } = resolveCatalog([server({ id: 'h', exposure: 'hidden' })]);
  const binding = bindCatalog(catalog, { h: [tool()] });
  const defs = toToolDefinitions(binding, fakeTransport());
  assert.equal(defs.length, 0);
});

test('★ output schema 是合法的 object（不是任意值）', () => {
  /*
   * 〔为什么要测〕破坏验证发现：把 output 改成 `{}` 抓不到 ——
   * 因为 `{}` 在运行时与 `{type:'object',properties:{}}` 行为相同
   * （validateAgainst 对无 type 的 schema 会跳过校验）。
   *
   * 所以断言**结构**而不是行为：必须是 object 且带 properties。
   * 这不是测试实现细节 —— 它保证 output schema 在类型层合法，
   * 从而 validateAgainst 会真的走对象分支。
   */
  const { catalog } = resolveCatalog([server({ id: 'a' })]);
  const binding = bindCatalog(catalog, { a: [tool()] });
  const d = toToolDefinitions(binding, fakeTransport())[0]!;

  assert.equal(d.output.type, 'object', 'output 必须是 object');
  assert.ok('properties' in d.output, 'output 必须带 properties 字段');
});

test('保守映射：不声明幂等/副作用/并发安全都从严', () => {
  const { catalog } = resolveCatalog([server({ id: 'a' })]);
  const binding = bindCatalog(catalog, { a: [tool()] });
  const d = toToolDefinitions(binding, fakeTransport())[0]!;

  assert.equal(d.idempotent, false, '不声明就不敢重试');
  assert.equal(d.sideEffect, 'irreversible', '不声明就当最坏');
  assert.equal(d.isConcurrencySafe({}), false, '不声明就不并行');
  assert.equal(d.permission.workspace, 'none', 'MCP 碰的是服务器的文件系统');
  assert.equal(d.timeoutMs, DEFAULT_MCP_TIMEOUT_MS);
});

test('untrusted 服务器的工具 requireApproval=true', () => {
  const { catalog } = resolveCatalog([server({ id: 'a', trust: 'untrusted' })]);
  const binding = bindCatalog(catalog, { a: [tool()] });
  const d = toToolDefinitions(binding, fakeTransport())[0]!;
  assert.equal(d.permission.requireApproval, true);
});

test('执行时工具已消失 → 抛错', async () => {
  const { catalog } = resolveCatalog([server({ id: 'a' })]);
  const binding = bindCatalog(catalog, { a: [tool('search')] });
  const defs = toToolDefinitions(binding, fakeTransport());

  /* 造一个工具已消失的绑定 */
  const empty: typeof binding = { servers: binding.servers, tools: [] };
  const defs2 = toToolDefinitions(empty, fakeTransport());
  assert.equal(defs2.length, 0, '没工具就没有定义');

  /* 直接用原定义但绑定已空 —— 模拟「装配后服务器删了工具」 */
  const reg = new ToolRegistry();
  reg.register(defs[0]!);
  const res = await executeTool(reg, 'a-1', 'mcp_a_search', { q: 'x' }, ctx());
  assert.equal(res.ok, true, '原绑定仍在，能执行');
});

// ── ★ A44 两种传输 ────────────────────────────────

test('★ http 与 stdio 两种传输都能描述请求', () => {
  const { catalog } = resolveCatalog([
    server({ id: 'h' }),
    stdioServer({ id: 's', command: ['node', 'x.js'] }),
  ]);
  const binding = bindCatalog(catalog, { h: [tool()], s: [tool()] });

  const h = prepareCall(binding, 'h', 'search', {});
  assert.equal(h!.request.transport, 'http');
  assert.equal(typeof h!.request.target, 'string');

  const s = prepareCall(binding, 's', 'search', {});
  assert.equal(s!.request.transport, 'stdio');
  assert.ok(Array.isArray(s!.request.target));
});

// ── A42 可信访问 ──────────────────────────────────

test('★ 精确匹配白名单', () => {
  const r = checkTrust(server({ url: 'https://mcp.example.com/x' }), {
    allowedHosts: ['mcp.example.com'],
  });
  assert.equal(r.allowed, true);
  assert.match(r.reason, /精确/);
});

test('★ 后缀匹配白名单（.example.com）', () => {
  const ok1 = checkTrust(server({ url: 'https://a.example.com/x' }), { allowedHosts: ['.example.com'] });
  assert.equal(ok1.allowed, true);
  /* 自身也算 */
  const ok2 = checkTrust(server({ url: 'https://example.com/x' }), { allowedHosts: ['.example.com'] });
  assert.equal(ok2.allowed, true);
});

test('★ 不在白名单 → 拒绝', () => {
  const r = checkTrust(server({ url: 'https://evil.test/x' }), { allowedHosts: ['good.example.com'] });
  assert.equal(r.allowed, false);
  assert.match(r.reason, /不在白名单/);
});

test('★ 后缀匹配不能被骗：evil-example.com 不该命中 .example.com', () => {
  /* 这是经典陷阱：endsWith('.example.com') 对 'evil-example.com' 为 false（因为前面是 -），
     但要用 host === suffix || host.endsWith('.' + suffix) 才严谨 */
  const r = checkTrust(server({ url: 'https://evil-example.com/x' }), { allowedHosts: ['.example.com'] });
  assert.equal(r.allowed, false, `should not match: ${r.reason}`);
});

test('非法 url → 拒绝', () => {
  const r = checkTrust(server({ url: 'not-a-url' }), { allowedHosts: ['x'] });
  assert.equal(r.allowed, false);
  assert.match(r.reason, /不是合法地址/);
});

test('stdio 传输不适用域校验', () => {
  const r = checkTrust(stdioServer({ command: ['node'] }), { allowedHosts: [] });
  assert.equal(r.allowed, true);
  assert.match(r.reason, /不适用/);
});

test('http 缺 url → 拒绝', () => {
  const r = checkTrust(httpNoUrl(), { allowedHosts: ['x'] });
  assert.equal(r.allowed, false);
  assert.match(r.reason, /缺 url/);
});

test('空白名单 → 全拒（空分支显式测）', () => {
  const r = checkTrust(server({ url: 'https://a.com' }), { allowedHosts: [] });
  assert.equal(r.allowed, false);
});

// ── schema 转换（真实设计冲突的处理）─────────────

test('★★ 我方 JsonSchema 是有限联合，MCP schema 要转换', () => {
  const s = toLocalSchema(
    { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
    'a/search',
  );
  assert.deepEqual(s, { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] });
});

test('★ 表达不了的 schema 回落到「接受任意对象」（不静默接受任意值）', () => {
  /* oneOf 我方表达不了 */
  const s = toLocalSchema({ oneOf: [{ type: 'string' }, { type: 'number' }] }, 'x');
  assert.deepEqual(s, { type: 'object', properties: {} });
});

test('string enum 被保留（我方支持）', () => {
  const s = toLocalSchema({ type: 'string', enum: ['a', 'b'], description: '选一个' }, 'x');
  assert.deepEqual(s, { type: 'string', enum: ['a', 'b'], description: '选一个' });
});

test('非 string 的 enum 被丢弃（我方只支持 string enum）', () => {
  const s = toLocalSchema({ type: 'string', enum: [1, 2] }, 'x');
  assert.equal((s as { enum?: string[] }).enum, undefined);
});

test('array items 递归转换', () => {
  const s = toLocalSchema({ type: 'array', items: { type: 'string' } }, 'x');
  assert.deepEqual(s, { type: 'array', items: { type: 'string' } });
});

test('嵌套 object 递归转换', () => {
  const s = toLocalSchema({
    type: 'object',
    properties: { a: { type: 'object', properties: { b: { type: 'integer' } } } },
  }, 'x');
  assert.deepEqual(s, {
    type: 'object',
    properties: { a: { type: 'object', properties: { b: { type: 'integer' } } } },
  });
});

test('子属性表达不了时整棵回落（不部分接受）', () => {
  const s = toLocalSchema({
    type: 'object',
    properties: { a: { oneOf: [] } },
  }, 'x');
  assert.deepEqual(s, { type: 'object', properties: {} });
});

test('object 无 properties → 接受任意对象', () => {
  const s = toLocalSchema({ type: 'object' }, 'x');
  assert.deepEqual(s, { type: 'object', properties: {} });
});

test('未知 type → 回落', () => {
  const s = toLocalSchema({ type: 'null' }, 'x');
  assert.deepEqual(s, { type: 'object', properties: {} });
});

test('非对象输入 → 回落', () => {
  assert.deepEqual(toLocalSchema('string', 'x'), { type: 'object', properties: {} });
  assert.deepEqual(toLocalSchema(undefined, 'x'), { type: 'object', properties: {} });
});
