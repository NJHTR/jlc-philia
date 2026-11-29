/**
 * 违规事件模型测试（§17 第 10 步，验收 12、17）。
 *
 * 两条验收：
 *   12 ★ 每次拒绝在 violations.ndjson 里有一条
 *   17 ★ 审计文件不可被 agent 触达
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';

import {
  FileViolationSink,
  MemoryViolationSink,
  SNIPPET_MAX,
  clipSnippet,
  defaultViolationPath,
  fileViolation,
  looksLikeSecret,
  networkViolation,
  policyViolation,
  summarize,
  type ViolationRecord,
} from '../src/violation.js';

/** 造一条记录。 */
function rec(over: Partial<ViolationRecord> = {}): Omit<ViolationRecord, 'seq'> {
  return {
    ts: '2026-01-01T00:00:00Z',
    agentId: 'a-code',
    violation: fileViolation({
      backend: 'windows-restricted-token',
      reason: 'policy-denied',
      path: '.git/config',
      rule: '.git/**',
      snippet: 'EPERM',
    }),
    ...over,
  };
}

// ══════════════════════════════════════════════════
// ★★ 验收 12：每次拒绝落一条
// ══════════════════════════════════════════════════

test('★★ 验收 12：文件 sink 落一条并能读回', () => {
  const dir = mkdtempSync(join(tmpdir(), 'viol-'));
  try {
    const sink = new FileViolationSink(join(dir, 'violations.ndjson'));
    sink.record(rec());
    const all = sink.readAll();
    assert.equal(all.length, 1);
    assert.equal(all[0]?.agentId, 'a-code');
    assert.equal(all[0]?.seq, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('★★ 验收 12：多次记录 → 序号递增且都能读回', () => {
  const dir = mkdtempSync(join(tmpdir(), 'viol-'));
  try {
    const sink = new FileViolationSink(join(dir, 'violations.ndjson'));
    sink.record(rec());
    sink.record(rec({ agentId: 'a-writer' }));
    sink.record(rec());

    const all = sink.readAll();
    assert.equal(all.length, 3);
    assert.deepEqual(all.map((x) => x.seq), [1, 2, 3]);
    assert.equal(all[1]?.agentId, 'a-writer');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('★★ 序号能跨实例续接（重启后不从头开始）', () => {
  /*
   * 〔为什么重要〕序号是"谁先谁后"的依据。
   * 重启后从 1 开始会让两条不同的记录撞号。
   */
  const dir = mkdtempSync(join(tmpdir(), 'viol-'));
  const path = join(dir, 'violations.ndjson');
  try {
    const a = new FileViolationSink(path);
    a.record(rec());
    a.record(rec());

    const b = new FileViolationSink(path); // 新实例
    b.record(rec());

    const all = b.readAll();
    assert.deepEqual(all.map((x) => x.seq), [1, 2, 3]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('★★ NDJSON：尾部损坏不影响前面（数组格式做不到）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'viol-'));
  const path = join(dir, 'violations.ndjson');
  try {
    const sink = new FileViolationSink(path);
    sink.record(rec());
    sink.record(rec());
    // 模拟尾部截断
    writeFileSync(path, '{"seq":1,"ts":"x","agentId":"a-code","violation":{"kind":"policy","dimension":"tool","detail":"d"}}\n{"seq":2,', 'utf8');

    const all = sink.readAll();
    assert.equal(all.length, 1, '好行还能读出来');
    assert.equal(all[0]?.seq, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('★ 目录不存在时自动创建', () => {
  const dir = mkdtempSync(join(tmpdir(), 'viol-'));
  try {
    const path = join(dir, 'deep', 'nested', 'violations.ndjson');
    const sink = new FileViolationSink(path);
    sink.record(rec());
    assert.equal(existsSync(path), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ══════════════════════════════════════════════════
// ★★ 验收 17：审计文件不在工作区内
// ══════════════════════════════════════════════════

test('★★ 验收 17：默认路径在 jlcHome 下，不在工作区', () => {
  /*
   * 〔为什么这条是验收 17 的核心〕
   * agent 改不了自己的审计。两道防线：
   *   ① 路径不在任何工作区里 → resolveInWorkspace 挡
   *   ② 沙箱 ACL 只授工作区 → 内核挡
   *
   * 这里验证 ①：默认路径是 <jlcHome>/violations.ndjson，
   * 而工作区是用户注册的项目目录 —— 两者不重叠。
   */
  const jlcHome = resolve('/home/user/.jlc');
  const p = defaultViolationPath(jlcHome);
  assert.equal(p, join(jlcHome, 'violations.ndjson'));

  // 它不在任何工作区里（工作区是 /work/proj 之类）
  const workspace = resolve('/work/proj');
  assert.ok(!p.startsWith(workspace + sep), '审计文件不能落在工作区内');
});

test('★★ 文件名是 violations.ndjson（与设计一致）', () => {
  assert.ok(defaultViolationPath('/x').endsWith('violations.ndjson'));
});

// ══════════════════════════════════════════════════
// ★★ snippet 截断
// ══════════════════════════════════════════════════

test('★★ snippet 超 512 被截断并标记', () => {
  /*
   * 〔为什么必须标记〕截断后不加标记，读日志的人会以为输出就这么多。
   */
  const long = 'x'.repeat(1000);
  const v = fileViolation({
    backend: 'none',
    reason: 'permission-denied',
    snippet: long,
  });
  assert.ok(v.snippet.length > SNIPPET_MAX, '保留了截断标记');
  assert.ok(v.snippet.length < long.length, '确实截短了');
  assert.match(v.snippet, /已截断/);
});

test('★ 短 snippet 不被改动', () => {
  const v = fileViolation({ backend: 'none', reason: 'permission-denied', snippet: 'EPERM' });
  assert.equal(v.snippet, 'EPERM');
});

test('★ clipSnippet 自定义上限', () => {
  assert.equal(clipSnippet('abcdefgh', 4), 'abcd…（已截断）');
});

// ══════════════════════════════════════════════════
// ★ 构造函数统一形状
// ══════════════════════════════════════════════════

test('★ fileViolation：path 的 undefined 统一成 null', () => {
  const v = fileViolation({ backend: 'none', reason: 'policy-denied' });
  assert.equal(v.path, null);
});

test('★ fileViolation：rule 未给时字段不出现', () => {
  const v = fileViolation({ backend: 'none', reason: 'policy-denied' });
  assert.equal('rule' in v, false);
});

test('★ fileViolation：六种 reason 都能构造', () => {
  const reasons = [
    'operation-not-permitted',
    'permission-denied',
    'read-only-file-system',
    'policy-denied',
    'failed-to-write-file',
    'parent-delete-denied',
  ] as const;
  for (const r of reasons) {
    const v = fileViolation({ backend: 'none', reason: r });
    assert.equal(v.reason, r);
  }
});

test('★ networkViolation 默认值', () => {
  const v = networkViolation({ backend: 'none', host: 'example.com', reason: 'blocked' });
  assert.equal(v.port, null);
  assert.equal(v.protocol, 'other');
  assert.equal(v.client, null);
});

test('★ policyViolation 的五个维度', () => {
  const dims = ['workspace-access', 'path-deny', 'tool', 'command', 'param'] as const;
  for (const d of dims) {
    const v = policyViolation(d, 'detail');
    assert.equal(v.dimension, d);
  }
});

// ══════════════════════════════════════════════════
// ★★ 统计（结构化 vs 字符串的价值）
// ══════════════════════════════════════════════════

test('★★ summarize 能数出"被拒最多的路径"', () => {
  /*
   * 〔这就是"结构化而不是字符串"的核心价值〕
   * 字符串日志只能人读；结构化能直接回答这个问题。
   */
  const records: ViolationRecord[] = [
    { seq: 1, ts: 't', agentId: 'a', violation: fileViolation({ backend: 'none', reason: 'policy-denied', path: '.git/config' }) },
    { seq: 2, ts: 't', agentId: 'a', violation: fileViolation({ backend: 'none', reason: 'policy-denied', path: '.git/config' }) },
    { seq: 3, ts: 't', agentId: 'b', violation: fileViolation({ backend: 'none', reason: 'policy-denied', path: '.env' }) },
  ];
  const s = summarize(records);
  assert.equal(s.total, 3);
  assert.equal(s.topPaths[0]?.path, '.git/config');
  assert.equal(s.topPaths[0]?.count, 2);
});

test('★★ summarize 能数出"命中最多的规则"', () => {
  const records: ViolationRecord[] = [
    { seq: 1, ts: 't', agentId: 'a', violation: fileViolation({ backend: 'none', reason: 'policy-denied', path: 'x', rule: '.git/**' }) },
    { seq: 2, ts: 't', agentId: 'a', violation: fileViolation({ backend: 'none', reason: 'policy-denied', path: 'y', rule: '.git/**' }) },
    { seq: 3, ts: 't', agentId: 'a', violation: fileViolation({ backend: 'none', reason: 'policy-denied', path: 'z', rule: '.env' }) },
  ];
  const s = summarize(records);
  assert.equal(s.topRules[0]?.rule, '.git/**');
  assert.equal(s.topRules[0]?.count, 2);
});

test('★ summarize 按 kind 与 agent 计数', () => {
  const records: ViolationRecord[] = [
    { seq: 1, ts: 't', agentId: 'a', violation: fileViolation({ backend: 'none', reason: 'policy-denied' }) },
    { seq: 2, ts: 't', agentId: 'a', violation: networkViolation({ backend: 'none', host: 'h', reason: 'blocked' }) },
    { seq: 3, ts: 't', agentId: 'b', violation: policyViolation('tool', 'd') },
  ];
  const s = summarize(records);
  assert.equal(s.byKind['file-system'], 1);
  assert.equal(s.byKind['network'], 1);
  assert.equal(s.byKind['policy'], 1);
  assert.equal(s.byAgent['a'], 2);
  assert.equal(s.byAgent['b'], 1);
});

test('★ summarize 空输入', () => {
  const s = summarize([]);
  assert.equal(s.total, 0);
  assert.deepEqual(s.topPaths, []);
  assert.deepEqual(s.topRules, []);
});

test('★ summarize 只取 top 5', () => {
  const records: ViolationRecord[] = [];
  for (let i = 0; i < 10; i += 1) {
    records.push({
      seq: i + 1,
      ts: 't',
      agentId: 'a',
      violation: fileViolation({ backend: 'none', reason: 'policy-denied', path: `p${i}` }),
    });
  }
  assert.equal(summarize(records).topPaths.length, 5);
});

// ══════════════════════════════════════════════════
// ★★ 审计不能含凭证
// ══════════════════════════════════════════════════

test('★★ looksLikeSecret 能识别常见凭证形态', () => {
  /*
   * 〔为什么这条重要〕违规日志会被贴到会话里、进日志文件。
   * 一旦含凭证明文，审计本身就成了泄漏源。
   */
  assert.equal(looksLikeSecret('sk-abcdefghijklmnopqrstuvwxyz'), true);
  assert.equal(looksLikeSecret('ghp_abcdefghijklmnopqrst'), true);
  assert.equal(looksLikeSecret('AKIAIOSFODNN7EXAMPLE'), true);
  assert.equal(looksLikeSecret('deadbeefdeadbeefdeadbeefdeadbeef'), true, '32 位十六进制');
});

test('★★ 普通文本不被误判', () => {
  assert.equal(looksLikeSecret('EPERM: operation not permitted'), false);
  assert.equal(looksLikeSecret('.git/config'), false);
  assert.equal(looksLikeSecret('npm install failed'), false);
});

// ══════════════════════════════════════════════════
// ★ 内存 sink
// ══════════════════════════════════════════════════

test('★ MemoryViolationSink 序号递增', () => {
  const sink = new MemoryViolationSink();
  sink.record(rec());
  sink.record(rec());
  assert.equal(sink.size, 2);
  assert.deepEqual(sink.all().map((x) => x.seq), [1, 2]);
});

test('★★ 没有持久化时也必须留痕（降级到内存）', () => {
  /*
   * 〔为什么〕即使没有文件，"它试过什么"也必须能回答。
   * 降级不等于跳过。
   */
  const sink = new MemoryViolationSink();
  sink.record(rec());
  assert.equal(sink.size, 1);
});
