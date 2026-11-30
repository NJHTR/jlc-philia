/**
 * 模式闸门测试（§17 第 20 步）。
 *
 * 这一步把 `sandbox-mode.ts`（零调用者）接进真实路径。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  EscalationLedger,
  escalatedNote,
  gateMode,
  isRealEscalation,
  modeDenyHint,
} from '../src/mode-gate.js';

// ══════════════════════════════════════════════════
// ★★ 验收 19：不指定模式 → 用当前模式（默认 read-only）
// ══════════════════════════════════════════════════

test('★★ 不指定 requested → 用 current', () => {
  const r = gateMode({ current: 'read-only' });
  assert.equal(r.kind, 'use');
  if (r.kind === 'use') {
    assert.equal(r.mode, 'read-only');
    assert.equal(r.escalated, false);
  }
});

test('★★★ 默认 current 是 read-only 时，写请求必须显式升权', () => {
  /*
   * 〔这是验收 19 的落点〕
   * 会话以 read-only 开始，想 workspace-write 必须：
   *   ① 请求 workspace-write
   *   ② 给 justification
   * 否则拒绝。
   */
  const noReq = gateMode({ current: 'read-only' }, {});
  assert.equal(noReq.kind, 'use');
  if (noReq.kind === 'use') assert.equal(noReq.mode, 'read-only');

  const noJust = gateMode({ current: 'read-only', requested: 'workspace-write' });
  assert.equal(noJust.kind, 'deny');
  if (noJust.kind === 'deny') assert.equal(noJust.code, 'missing-justification');

  const ok = gateMode({
    current: 'read-only',
    requested: 'workspace-write',
    justification: '要装依赖',
  });
  assert.equal(ok.kind, 'use');
  if (ok.kind === 'use') {
    assert.equal(ok.mode, 'workspace-write');
    assert.equal(ok.escalated, true);
  }
});

// ══════════════════════════════════════════════════
// ★★ 同模式不消耗额度
// ══════════════════════════════════════════════════

test('★★★ 同模式重复请求不消耗升权额度', () => {
  /*
   * 〔为什么这条重要〕
   * 若先查 ledger 再判同模式，重复用当前模式会被误拒。
   * 顺序必须是「同模式 → 直接用」在「一次限制」之前。
   */
  const ledger = new EscalationLedger();
  for (let i = 0; i < 5; i += 1) {
    const r = gateMode(
      { current: 'workspace-write', requested: 'workspace-write', argv: ['npm', 'test'] },
      { ledger },
    );
    assert.equal(r.kind, 'use', `第 ${i + 1} 次应放行`);
    if (r.kind === 'use') assert.equal(r.escalated, false);
  }
  assert.equal(ledger.size, 0, '同模式不该记录额度');
});

// ══════════════════════════════════════════════════
// ★★ 非法模式名
// ══════════════════════════════════════════════════

test('★★★ 非法模式名 → deny（invalid-mode）', () => {
  const r = gateMode({ current: 'read-only', requested: 'workspace_write' });
  assert.equal(r.kind, 'deny');
  if (r.kind === 'deny') assert.equal(r.code, 'invalid-mode');
});

// ══════════════════════════════════════════════════
// ★★ 阶梯
// ══════════════════════════════════════════════════

test('★★★ 更窄的目标 → deny（narrower）', () => {
  /*
   * 〔为什么拒绝〕更窄应直接用更窄模式，不是"升权"。
   */
  const r = gateMode({
    current: 'workspace-write',
    requested: 'read-only',
    justification: '想只读',
  });
  assert.equal(r.kind, 'deny');
  if (r.kind === 'deny') assert.equal(r.code, 'narrower');
});

test('★★★ read-only 可直接升到 danger-full-access（阶梯允许）', () => {
  const r = gateMode({
    current: 'read-only',
    requested: 'danger-full-access',
    justification: '需要全盘操作',
  });
  assert.equal(r.kind, 'use');
  if (r.kind === 'use') assert.equal(r.mode, 'danger-full-access');
});

// ══════════════════════════════════════════════════
// ★★ 一次限制
// ══════════════════════════════════════════════════

test('★★★ 验收 22：升权必须给 justification（四种缺失形态）', () => {
  /*
   * 〔为什么需要独立一条〕
   * 原来的断言混在「验收 19」那条里 —— 那是"默认 read-only"的语境。
   * 验收 22 说的是**"带更宽模式但无理由"**，
   * 它应该在**任何** current 模式下都成立。
   *
   * 〔为什么"没理由"有四种形态〕
   *   · 完全没给（undefined）
   *   · 空串
   *   · 只有空白
   *   · 给了但目标更窄（那种是 narrower，不是 22 的事）
   */

  /* ① 完全没给 */
  const a = gateMode({ current: 'read-only', requested: 'workspace-write' });
  assert.equal(a.kind, 'deny');
  if (a.kind === 'deny') assert.equal(a.code, 'missing-justification');

  /* ② 空串 */
  const b = gateMode({ current: 'read-only', requested: 'workspace-write', justification: '' });
  assert.equal(b.kind, 'deny');
  if (b.kind === 'deny') assert.equal(b.code, 'missing-justification');

  /* ③ 只有空白 */
  const c = gateMode({ current: 'read-only', requested: 'workspace-write', justification: '   ' });
  assert.equal(c.kind, 'deny');
  if (c.kind === 'deny') assert.equal(c.code, 'missing-justification');

  /*
   * ④ 任何 current 模式下都成立 ——
   * 不只是默认 read-only。
   */
  const d = gateMode({ current: 'workspace-write', requested: 'danger-full-access' });
  assert.equal(d.kind, 'deny');
  if (d.kind === 'deny') assert.equal(d.code, 'missing-justification');

  /*
   * ⑤ 给了理由才放行（对照）
   *
   * 〔注意返回值的两层〕
   * gateMode 返回 ModeGateResult，只有 'use' | 'deny'。
   * 'needs-approval' 是**下层** checkEscalation 的 EscalationDecision —— 两层别混。
   *
   * 所以给了理由后：kind='use' + escalated=true + mode 是目标模式。
   */
  const e = gateMode({
    current: 'read-only',
    requested: 'workspace-write',
    justification: '要跑 npm install',
  });
  assert.equal(e.kind, 'use');
  if (e.kind === 'use') {
    assert.equal(e.mode, 'workspace-write');
    assert.equal(e.escalated, true, '应标记为升权');
  }
});

test('★★★ 验收 23：同一条命令只能升权一次', () => {
  const ledger = new EscalationLedger();
  const argv = ['npm', 'install'];

  const first = gateMode(
    { current: 'read-only', requested: 'workspace-write', justification: '装依赖', argv },
    { ledger },
  );
  assert.equal(first.kind, 'use');

  const second = gateMode(
    { current: 'read-only', requested: 'workspace-write', justification: '再装一次', argv },
    { ledger },
  );
  assert.equal(second.kind, 'deny');
  if (second.kind === 'deny') assert.equal(second.code, 'already-escalated');
});

test('★★ 不同命令各自独立', () => {
  const ledger = new EscalationLedger();
  const a = gateMode(
    { current: 'read-only', requested: 'workspace-write', justification: 'j', argv: ['a'] },
    { ledger },
  );
  const b = gateMode(
    { current: 'read-only', requested: 'workspace-write', justification: 'j', argv: ['b'] },
    { ledger },
  );
  assert.equal(a.kind, 'use');
  assert.equal(b.kind, 'use');
});

test('★★ 不给 ledger 时不做一次限制（但 escalated 仍标记）', () => {
  const r = gateMode({
    current: 'read-only',
    requested: 'workspace-write',
    justification: 'j',
    argv: ['npm', 'install'],
  });
  assert.equal(r.kind, 'use');
  if (r.kind === 'use') assert.equal(r.escalated, true);
});

test('★★ 不给 argv 时不做一次限制', () => {
  const ledger = new EscalationLedger();
  const r = gateMode(
    { current: 'read-only', requested: 'workspace-write', justification: 'j' },
    { ledger },
  );
  assert.equal(r.kind, 'use');
  assert.equal(ledger.size, 0, '没有 argv 就不该记录');
});

test('★★★ 被拒的升权不消耗额度', () => {
  /*
   * 〔为什么〕缺 justification 的请求不该消耗额度 ——
   * 否则"补上理由再试一次"就会失败。
   */
  const ledger = new EscalationLedger();
  const argv = ['npm', 'install'];

  const denied = gateMode(
    { current: 'read-only', requested: 'workspace-write', argv },
    { ledger },
  );
  assert.equal(denied.kind, 'deny');

  const ok = gateMode(
    { current: 'read-only', requested: 'workspace-write', justification: '装依赖', argv },
    { ledger },
  );
  assert.equal(ok.kind, 'use', '补上理由后应能成功');
});

// ══════════════════════════════════════════════════
// ★ 说明文本
// ══════════════════════════════════════════════════

test('★★ 升权提示包含 from / to / 理由 / 一次性', () => {
  const n = escalatedNote('read-only', 'workspace-write', '装依赖');
  assert.match(n, /read-only/);
  assert.match(n, /workspace-write/);
  assert.match(n, /装依赖/);
  assert.match(n, /只能升权一次/);
});

test('★★ 五种拒绝各有不同提示', () => {
  const codes = [
    'invalid-mode',
    'narrower',
    'not-in-ladder',
    'missing-justification',
    'already-escalated',
  ] as const;
  const hints = codes.map((c) => modeDenyHint(c));
  assert.equal(new Set(hints).size, 5, '五种提示各不相同');
  for (const h of hints) assert.match(h, /^\[sandbox:/);
});

// ══════════════════════════════════════════════════
// ★ isRealEscalation
// ══════════════════════════════════════════════════

test('★ isRealEscalation 只认更宽', () => {
  assert.equal(isRealEscalation('read-only', 'workspace-write'), true);
  assert.equal(isRealEscalation('read-only', 'read-only'), false);
  assert.equal(isRealEscalation('workspace-write', 'read-only'), false);
});
