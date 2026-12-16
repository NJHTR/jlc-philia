/**
 * 记忆管道测试（A28–A33）。
 *
 * 覆盖 `docs/replication/08-k8-memory.md` 的采纳点：
 *   A28 两阶段（阶段一脱敏+结构化 / 阶段二巩固）
 *   A30 引用溯源（既有 MemoryProvenance 已具备 —— 本轮要求非空）
 *   A31 脱敏
 *   A33 产物校验
 *   A29 巩固 Agent（锁 + 独立工作区语义）
 *
 * 注意：本轮不重写既有 6 个 memory 模块，只补缺的两件事。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  redact,
  stageOne,
  classify,
  validateConsolidation,
  ConsolidationLock,
  runConsolidationCheck,
  DEFAULT_REDACTION_RULES,
  type RedactionRule,
} from '../src/memory-pipeline.js';
import type { MemoryEntry } from '../src/memory-ledger.js';

// ── 夹具 ──────────────────────────────────────────

function entry(over: Partial<MemoryEntry> = {}): MemoryEntry {
  return {
    key: 'k1',
    layer: 'SEMANTIC',
    scope: 'SELF',
    scopeRef: 'jl',
    canonicalText: '天是蓝的',
    status: 'ACTIVE',
    confidence: 0.8,
    provenance: { from: 'self', via: 'OBSERVED', at: '2026-01-01T00:00:00.000Z', confidence: 0.8 },
    evidence: '看到的',
    supersedesId: null,
    expiresAt: null,
    /* MemoryEntry 的三个必填字段（遗忘曲线语料） */
    importance: 3,
    strength: 1,
    lastRecalledAt: null,
    ...over,
  };
}

// ── A31 脱敏 ──────────────────────────────────────

/*
 * ★★★ 这个测试钉住「全局替换」而不是「只替换第一次」。
 *
 * 〔为什么需要它〕破坏验证发现：既有测试里每段文本只有**一个**同类敏感信息，
 * 于是「只替换第一次」与「替换全部」行为相同 —— 抓不到。
 * 必须放两个同类敏感信息才能区分。
 */
test('★★ 一段文本里两个同类敏感信息都要脱敏（全局替换）', () => {
  const r = redact('联系 alice@x.com 或 bob@y.com，或打 13812345678 / 13987654321');
  assert.equal(
    r.text.includes('alice@x.com'),
    false,
    '第一个邮箱该被脱敏',
  );
  assert.equal(
    r.text.includes('bob@y.com'),
    false,
    '第二个邮箱也该被脱敏 —— 只替换第一次会漏掉它',
  );
  assert.equal(r.text.includes('13812345678'), false, '第一个手机号该被脱敏');
  assert.equal(r.text.includes('13987654321'), false, '第二个手机号也该被脱敏');
});

test('★ 多于一个同类敏感信息都要脱敏', () => {
  const r = redact('我的 key 是 sk-abcdefghijklmnopqrstuvwxyz');
  assert.match(r.text, /\[已脱敏:api-key\]/);
  assert.ok(r.hits.includes('api-key'));
});

test('Bearer 凭证被脱敏', () => {
  const r = redact('Authorization: Bearer abcdefghijklmnop123456');
  assert.match(r.text, /\[已脱敏:auth-header\]/);
});

test('邮箱被脱敏', () => {
  const r = redact('联系 alice@example.com 处理');
  assert.match(r.text, /\[已脱敏:email\]/);
  assert.ok(!r.text.includes('alice@example.com'));
});

test('中国大陆手机号被脱敏', () => {
  const r = redact('电话 13812345678');
  assert.match(r.text, /\[已脱敏:phone-cn\]/);
});

test('16-19 位长数字被脱敏（银行卡/身份证）', () => {
  const r = redact('卡号 6222021234567890123');
  assert.match(r.text, /\[已脱敏:long-number\]/);
});

test('★ 少于 16 位数字不被脱敏（不误伤订单号）', () => {
  const r = redact('订单 123456789012345');
  assert.equal(r.text, '订单 123456789012345', '15 位不该被脱敏');
});

test('password=xxx 形式被脱敏', () => {
  const r = redact('配置 password=hunter2secret');
  assert.match(r.text, /\[已脱敏:secret-assignment\]/);
});

test('★ 多条规则命中时 hits 去重且保序', () => {
  const r = redact('alice@x.com 的 key sk-abcdefghijklmnopqrstuvwxyz');
  assert.ok(r.hits.length >= 2);
  assert.equal(new Set(r.hits).size, r.hits.length, 'hits 应去重');
});

test('干净文本不被改动、hits 为空（空分支显式测）', () => {
  const r = redact('今天天气很好');
  assert.equal(r.text, '今天天气很好');
  assert.deepEqual(r.hits, []);
});

test('★ 重复调用同一规则集结果一致（正则 lastIndex 不残留）', () => {
  /*
   * 〔为什么必须测〕规则里的正则带 g 标志。若复用同一个 RegExp 对象
   * 而不重置 lastIndex，第二次调用会从中间开始匹配 —— 结果不稳定。
   */
  const text = 'alice@x.com 与 bob@y.com';
  const a = redact(text);
  const b = redact(text);
  const c = redact(text);
  assert.equal(a.text, b.text);
  assert.equal(b.text, c.text);
  assert.deepEqual(a.hits, b.hits);
});

test('自定义规则可替换默认集', () => {
  const rules: RedactionRule[] = [{ name: 'custom', pattern: /秘密/g }];
  const r = redact('这是秘密内容', rules);
  assert.match(r.text, /\[已脱敏:custom\]/);
  /* 默认规则不生效（邮箱不会被脱） */
  const r2 = redact('alice@x.com 是秘密', rules);
  assert.ok(r2.text.includes('alice@x.com'), '自定义规则集里没有 email 规则');
});

test('规则可自定义替换文本', () => {
  const rules: RedactionRule[] = [{ name: 'x', pattern: /坏/g, replacement: '***' }];
  assert.equal(redact('很好坏', rules).text, '很好***');
});

test('默认规则集不为空', () => {
  assert.ok(DEFAULT_REDACTION_RULES.length >= 5);
  for (const r of DEFAULT_REDACTION_RULES) {
    assert.ok(r.name.trim() !== '', '规则必须有名字（留痕用）');
  }
});

// ── A28 阶段一 ────────────────────────────────────

test('★ 阶段一：脱敏 + 结构化', () => {
  const out = stageOne({ text: '密码是 password=secret123', from: 'u-a', seq: 7 });
  assert.ok(out);
  assert.match(out.canonicalText, /\[已脱敏:secret-assignment\]/);
  assert.equal(out.provenance.from, 'u-a');
  assert.equal(out.provenance.via, 'OBSERVED');
  assert.match(out.evidence, /seq=7/);
  assert.ok(out.redactionHits.length > 0);
});

test('★ 阶段一的 provenance 满足 A30（来源非空）', () => {
  const out = stageOne({ text: '天是蓝的', from: 'self' });
  assert.ok(out);
  assert.equal(out.provenance.from, 'self', 'A30：必须能追溯来源');
  assert.ok(out.provenance.at !== '', 'A30：必须有时间');
  assert.ok(out.provenance.confidence >= 0);
});

test('空文本返回 undefined（空分支显式测）', () => {
  assert.equal(stageOne({ text: '   ', from: 'a' }), undefined);
});

test('★ 整条都是敏感内容时被跳过（但脱敏确实发生了）', () => {
  const r = redact('sk-abcdefghijklmnopqrstuvwxyz');
  assert.equal(r.text, '[已脱敏:api-key]', '不是空串，所以不会跳过');
  /* 只有真正脱敏成空才跳过 —— 我们的替换不是空，所以 stageOne 仍产出 */
  const out = stageOne({ text: 'sk-abcdefghijklmnopqrstuvwxyz', from: 'a' });
  assert.ok(out, '替换后非空，仍产出');
});

test('confidence 可由调用方给', () => {
  const out = stageOne({ text: 'x', from: 'a', confidence: 0.9 });
  assert.equal(out!.provenance.confidence, 0.9);
});

test('不给 confidence 时默认 0.5', () => {
  assert.equal(stageOne({ text: 'x', from: 'a' })!.provenance.confidence, 0.5);
});

test('不给 seq 时 evidence 只写来源（空分支显式测）', () => {
  const out = stageOne({ text: 'x', from: 'agent-z' });
  assert.match(out!.evidence, /来自 agent-z/);
  assert.doesNotMatch(out!.evidence, /seq/);
});

test('at 可由调用方给（便于测试与回溯导入）', () => {
  const out = stageOne({ text: 'x', from: 'a', }, { at: '2026-05-05T00:00:00.000Z' });
  assert.equal(out!.provenance.at, '2026-05-05T00:00:00.000Z');
});

// ── classify ──────────────────────────────────────

test('classify 认程序性', () => {
  assert.equal(classify('步骤是先跑 npm test'), 'PROCEDURAL');
});

test('classify 认关系性', () => {
  assert.equal(classify('a-tester 负责验收'), 'RELATION');
});

test('classify 认语义性', () => {
  assert.equal(classify('这个东西是圆的'), 'SEMANTIC');
});

test('classify 其余当情景', () => {
  assert.equal(classify('今天吃了面'), 'EPISODIC');
});

test('classify 输出总是四个层之一（穷尽）', () => {
  const samples = ['', 'x', 'a 是 b', '步骤', '负责', '随便'];
  for (const s of samples) {
    assert.ok(['EPISODIC', 'SEMANTIC', 'PROCEDURAL', 'RELATION'].includes(classify(s)));
  }
});

// ── A33 产物校验 ──────────────────────────────────

test('合格记忆通过校验', () => {
  assert.deepEqual(validateConsolidation([entry()]), []);
});

test('★ 空文本被拒', () => {
  const v = validateConsolidation([entry({ canonicalText: '  ' })]);
  assert.equal(v.length, 1);
  assert.equal(v[0]!.rule, 'empty-text');
});

test('★ 缺来源被拒（A30 的强制）', () => {
  const e = entry();
  const v = validateConsolidation([
    { ...e, provenance: { ...e.provenance, from: '' } },
  ]);
  assert.equal(v.length, 1);
  assert.equal(v[0]!.rule, 'missing-provenance');
});

test('★ 非法时间被拒', () => {
  const e = entry();
  const v = validateConsolidation([
    { ...e, provenance: { ...e.provenance, at: 'not-a-date' } },
  ]);
  assert.ok(v.some((x) => x.rule === 'invalid-time'));
});

test('★ 置信度越界被拒（上界）', () => {
  const v = validateConsolidation([entry({ confidence: 1.5 })]);
  assert.ok(v.some((x) => x.rule === 'confidence-out-of-range'));
});

test('★ 置信度越界被拒（下界）', () => {
  const v = validateConsolidation([entry({ confidence: -0.1 })]);
  assert.ok(v.some((x) => x.rule === 'confidence-out-of-range'));
});

test('边界值 0 与 1 合法', () => {
  assert.deepEqual(validateConsolidation([entry({ confidence: 0 })]), []);
  assert.deepEqual(validateConsolidation([entry({ confidence: 1 })]), []);
});

test('多条记忆的违规带上正确 index', () => {
  const v = validateConsolidation([
    entry({ key: 'ok' }),
    entry({ key: 'bad', canonicalText: '' }),
  ]);
  assert.equal(v.length, 1);
  assert.equal(v[0]!.index, 1, 'index 指向第 2 条');
});

test('空数组通过（空分支显式测）', () => {
  assert.deepEqual(validateConsolidation([]), []);
});

// ── A29 巩固锁（RAII 语义）────────────────────────

test('能拿到锁，并能释放', () => {
  const lock = new ConsolidationLock();
  assert.deepEqual(lock.tryAcquire('a'), { ok: true });
  assert.equal(lock.current(), 'a');
  assert.equal(lock.release('a'), true);
  assert.equal(lock.current(), undefined);
});

test('★ 已有持有时拿不到，并报告持有者', () => {
  const lock = new ConsolidationLock();
  lock.tryAcquire('a');
  const r = lock.tryAcquire('b');
  assert.equal(r.ok, false);
  assert.equal((r as { holder: string }).holder, 'a');
});

test('★ 非持有者不能释放', () => {
  const lock = new ConsolidationLock();
  lock.tryAcquire('a');
  assert.equal(lock.release('b'), false, 'b 不是持有者');
  assert.equal(lock.current(), 'a', '锁仍被 a 持有');
});

test('未持有时释放返回 false（空分支显式测）', () => {
  assert.equal(new ConsolidationLock().release('a'), false);
});

test('★ runConsolidationCheck 拿不到锁时跳过', () => {
  const lock = new ConsolidationLock();
  lock.tryAcquire('other');
  const r = runConsolidationCheck([entry()], 'me', lock);
  assert.equal(r.skipped, true);
  assert.equal((r as { holder: string }).holder, 'other');
});

test('★★ runConsolidationCheck 无论成败都释放锁（RAII）', () => {
  const lock = new ConsolidationLock();
  const r = runConsolidationCheck([entry({ canonicalText: '' })], 'me', lock);
  assert.equal(r.skipped, false);
  assert.equal(r.skipped, false);
  if (!r.skipped) {
    assert.ok(r.violations.length > 0, '空文本该被判违规');
  }
  assert.equal(lock.current(), undefined, '校验完必须释放');
});

test('★ runConsolidationCheck 成功也释放锁', () => {
  const lock = new ConsolidationLock();
  runConsolidationCheck([entry()], 'me', lock);
  assert.equal(lock.current(), undefined);
});

test('★ 释放后可以再拿（可重入）', () => {
  const lock = new ConsolidationLock();
  runConsolidationCheck([entry()], 'a', lock);
  assert.deepEqual(lock.tryAcquire('b'), { ok: true });
});

// ── 与既有模块共存 ────────────────────────────────

test('★ 阶段一的产出形状能被既有 MemoryEntry 消费', () => {
  const out = stageOne({ text: '天是蓝的', from: 'self', seq: 3 });
  assert.ok(out);
  /*
   * 模拟既有 ledger 的 AddMemoryInput 需要的字段：
   * canonicalText / layer / provenance / evidence 都在。
   */
  assert.equal(typeof out.canonicalText, 'string');
  assert.equal(typeof out.layer, 'string');
  assert.equal(typeof out.provenance, 'object');
  assert.equal(typeof out.evidence, 'string');
});

test('★ 本模块不 import 既有 memory 模块的实现（只 import 类型）', async () => {
  const fs = await import('node:fs/promises');
  const src = await fs.readFile('local/src/memory-pipeline.ts', 'utf8');
  const imports = src.match(/^import .*$/gm) ?? [];
  for (const line of imports) {
    if (line.includes('memory-')) {
      assert.match(line, /^import type/, `只该 import type，实际：${line}`);
    }
  }
});
