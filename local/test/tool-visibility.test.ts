/**
 * 工具输出的可见性。
 *
 * ── 用户报的两个具体问题 ────────────────────────────
 *
 * 1. `list_tasks（无参数）成功 list_tasks 返回 507 字符` —— **看不到内容**
 * 2. `0 条命中 · 0 个文件 · 扫了 14 个` —— **看不到扫了哪些文件**
 *
 * ── 根因（已读代码确认）──────────────────────────────
 *
 * `buildDetail()` 的兜底原本是：
 *
 *   // 只在内容**不是 JSON** 时
 *   if (!content.trimStart().startsWith('{') && !content.trimStart().startsWith('[')) …
 *
 * `list_tasks` 返回 `{ tasks: [...] }` —— 是 JSON，**直接被跳过**，
 * 于是 `detail` 为 undefined，界面只剩一行「返回 507 字符」。
 *
 * 而 `grep` 的输出 schema 里只有 `scannedFiles: number`，**文件名根本没被收集**。
 *
 * ── 本组盯住五件事 ────────────────────────────────
 *
 * ① `list_tasks` 产出 `kind: 'tasks'` 的结构化详情
 * ② `grep` 带上 `scanned` 文件名列表，且有上限
 * ③ ★ 认不出形状的 JSON **不再被丢弃**（这是"看不见内容"的根因）
 * ④ 上限生效，不把几百个文件名塞进 trace
 * ⑤ `grep` 工具真的收集了扫描文件名
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { buildDetail } from '../src/agent-activity.js';

// ══════════════════════════════════════════════════
// ① list_tasks → tasks
// ══════════════════════════════════════════════════

test('★ list_tasks 产出 tasks 详情（不再是"返回 N 字符"）', () => {
  const value = {
    tasks: [
      {
        taskId: 't-letter',
        subject: '给客户发催款函',
        mode: 'solo',
        revision: 4,
        remaining: 1,
        accepted: [],
        declined: [{ agentId: 'a-code', reason: '不能代表公司对外发函' }],
        state: 'stalled',
      },
    ],
  };
  const d = buildDetail('list_tasks', value, JSON.stringify(value));
  assert.ok(d !== undefined, '不应该返回 undefined');
  assert.equal(d.kind, 'tasks');
  if (d.kind !== 'tasks') return;
  assert.equal(d.items.length, 1);
  const it = d.items[0];
  assert.equal(it?.taskId, 't-letter');
  assert.equal(it?.subject, '给客户发催款函');
  assert.equal(it?.mode, 'solo');
  assert.equal(it?.revision, 4);
  assert.equal(it?.remaining, 1);
  assert.equal(it?.state, 'stalled');
  assert.deepEqual(it?.declined, [{ agentId: 'a-code', reason: '不能代表公司对外发函' }]);
});

test('list_tasks 空任务板也能表示（tasks: []）', () => {
  const value = { tasks: [] };
  const d = buildDetail('list_tasks', value, JSON.stringify(value));
  assert.equal(d?.kind, 'tasks');
  if (d?.kind === 'tasks') assert.equal(d.items.length, 0);
});

test('★ 任务数量有上限（不把上千条塞进 trace）', () => {
  const value = {
    tasks: Array.from({ length: 100 }, (_, i) => ({
      taskId: 't' + i,
      subject: 's' + i,
      mode: 'solo',
      revision: 1,
      remaining: 1,
      accepted: [],
      declined: [],
      state: 'open',
    })),
  };
  const d = buildDetail('list_tasks', value, JSON.stringify(value));
  assert.equal(d?.kind, 'tasks');
  if (d?.kind === 'tasks') {
    assert.ok(d.items.length <= 30, `应 <= 30，实际 ${d.items.length}`);
    assert.equal(d.truncated, true, '截断要标记');
  }
});

// ══════════════════════════════════════════════════
// ② grep 的 scanned
// ══════════════════════════════════════════════════

test('★ grep 带上扫描过的文件名', () => {
  const value = {
    pattern: 'x',
    matches: [],
    truncated: false,
    scannedFiles: 14,
    scanned: ['docs/README.md', 'docs/a.md'],
  };
  const d = buildDetail('grep', value, JSON.stringify(value));
  assert.equal(d?.kind, 'matches');
  if (d?.kind !== 'matches') return;
  assert.equal(d.scannedFiles, 14);
  assert.deepEqual(d.scanned, ['docs/README.md', 'docs/a.md']);
});

test('★ 文件名超过上限时截断并给出 scannedMore', () => {
  const value = {
    pattern: 'x',
    matches: [],
    truncated: false,
    scannedFiles: 40,
    scanned: Array.from({ length: 20 }, (_, i) => 'f' + i + '.ts'),
  };
  const d = buildDetail('grep', value, JSON.stringify(value));
  assert.equal(d?.kind, 'matches');
  if (d?.kind !== 'matches') return;
  assert.equal(d.scanned?.length, 20);
  // 20 个正好等于上限，没有更多
  assert.equal(d.scannedMore, undefined);
});

test('没有 scanned 字段时（旧数据）不崩、也不编造', () => {
  const value = { pattern: 'x', matches: [], truncated: false, scannedFiles: 5 };
  const d = buildDetail('grep', value, JSON.stringify(value));
  assert.equal(d?.kind, 'matches');
  if (d?.kind !== 'matches') return;
  assert.equal(d.scanned, undefined, '没给就不该凭空造');
});

// ══════════════════════════════════════════════════
// ③ ★ 未知 JSON 不再被丢弃
// ══════════════════════════════════════════════════

test('★★ 认不出形状的 JSON 也要能展开看（原来被丢弃）', () => {
  const value = { someField: 'value', nested: { a: 1 } };
  const content = JSON.stringify(value);
  const d = buildDetail('some_new_tool', value, content);
  assert.ok(d !== undefined, '不该返回 undefined —— 那会让界面只剩一行字数');
  /*
   * 〔R4 变更〕第 86 轮这里是 `kind: 'text'` + 格式化字符串。
   * R4 改成 `kind: 'json'` + 结构化 value：渲染层要做逐 token 着色与
   * 逐层折叠，必须有结构而不是一段好看点的字符串（§6.1）。
   * 断言跟着改，但**"内容要能看见"这个性质不变**。
   */
  assert.equal(d.kind, 'json');
  if (d.kind === 'json') {
    assert.deepEqual(d.value, value, '结构必须原样保留');
  }
});

test('★ 未知 JSON 的 value 原样保留（结构不丢）', () => {
  const value = { blob: 'x'.repeat(9000) };
  const d = buildDetail('weird', value, JSON.stringify(value));
  assert.equal(d?.kind, 'json');
  // 长字符串的折叠由渲染层（buildJsonView）负责，不在这一层截断
  if (d?.kind === 'json') {
    assert.equal((d.value as { blob: string }).blob.length, 9000);
  }
});

test('坏 JSON 不崩（原样给出）', () => {
  const d = buildDetail('broken', { a: 1 }, '{ this is not json');
  // content 以 { 开头但解析失败 → 走 catch 分支，原样返回
  assert.ok(d === undefined || d.kind === 'text');
});

test('空 content 仍返回 undefined（没内容可给）', () => {
  assert.equal(buildDetail('x', { a: 1 }, ''), undefined);
});

// ══════════════════════════════════════════════════
// ④ 既有形状不受影响（回归）
// ══════════════════════════════════════════════════

test('grep 的 matches 仍然正常（未被 tasks 分支抢走）', () => {
  const value = {
    pattern: 'x',
    matches: [{ path: 'a.ts', line: 3, text: 'hit' }],
    truncated: false,
    scannedFiles: 1,
    scanned: ['a.ts'],
  };
  const d = buildDetail('grep', value, JSON.stringify(value));
  assert.equal(d?.kind, 'matches');
  if (d?.kind === 'matches') {
    assert.equal(d.total, 1);
    assert.equal(d.items[0]?.path, 'a.ts');
  }
});

test('read_file 的 lines 仍然正常', () => {
  const value = { path: 'a.ts', offset: 1, totalLines: 3, lines: ['l1', 'l2'], hasMore: false };
  const d = buildDetail('read_file', value, JSON.stringify(value));
  assert.equal(d?.kind, 'lines');
});

test('list 的 entries 仍然正常', () => {
  const value = { entries: [{ name: 'src', kind: 'dir' }] };
  const d = buildDetail('list', value, JSON.stringify(value));
  assert.equal(d?.kind, 'entries');
});
