/**
 * 第 4 档沙箱测试（A36）。
 *
 * 覆盖 `docs/replication/09-api-protocol.md` 的采纳点 A36：
 *   SandboxPolicy 第 4 档 ExternalSandbox。
 *
 * 本轮最重要的命题（必须被测试钉住）：
 *   ★★ ExternalSandbox 改变的只是「谁来隔离」，不是「检查做不做」。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  EXTERNAL_SANDBOX_MODE,
  isolationOwner,
  decideConfine,
  externalFailClosedView,
  assertExternalPolicy,
  toSandboxModeForConfine,
  makeExternalTrace,
  type ExtendedSandboxMode,
  type ExternalSandboxPolicy,
} from '../src/external-sandbox.js';
// ── 四档齐全 ──────────────────────────────────────

test('四档模式都能被处理（穷尽）', () => {
  const modes: ExtendedSandboxMode[] = ['read-only', 'workspace-write', 'danger-full-access', 'external'];
  for (const m of modes) {
    const d = decideConfine(m);
    assert.equal(typeof d.shouldConfine, 'boolean', `${m} 必须有决策`);
    assert.equal(d.mustStillCheck, true, `${m} 必须仍然检查`);
    assert.ok(d.reason.trim() !== '', `${m} 必须有理由`);
  }
});

test('既有三档的名字不变（纯增量）', () => {
  assert.equal(EXTERNAL_SANDBOX_MODE, 'external');
  /* 三档仍可用 */
  for (const m of ['read-only', 'workspace-write', 'danger-full-access'] as const) {
    assert.ok(decideConfine(m).shouldConfine !== undefined);
  }
});

// ── 隔离责任归属 ──────────────────────────────────

test('★ 前三档由我方隔离，第 4 档由外部隔离', () => {
  assert.equal(isolationOwner('read-only'), 'self');
  assert.equal(isolationOwner('workspace-write'), 'self');
  assert.equal(isolationOwner('danger-full-access'), 'self');
  assert.equal(isolationOwner('external'), 'external');
});

test('★★ 这是第 4 档与前三档的唯一本质区别', () => {
  /*
   * 把「谁来隔离」与「检查做不做」分开之后：
   * 前三档 owner=self，第 4 档 owner=external —— 这是区别
   * 但四档的 mustStillCheck 都是 true —— 这不是区别
   */
  const all: ExtendedSandboxMode[] = ['read-only', 'workspace-write', 'danger-full-access', 'external'];
  const owners = all.map((m) => isolationOwner(m));
  assert.deepEqual(owners, ['self', 'self', 'self', 'external']);
  assert.ok(all.every((m) => decideConfine(m).mustStillCheck === true), '检查对所有档都生效');
});

// ── 包装决策 ──────────────────────────────────────

test('read-only 要包装', () => {
  const d = decideConfine('read-only');
  assert.equal(d.shouldConfine, true);
  assert.match(d.reason, /read-only/);
});

test('workspace-write 要包装', () => {
  assert.equal(decideConfine('workspace-write').shouldConfine, true);
});

test('★ danger-full-access 不包装，但仍然检查', () => {
  const d = decideConfine('danger-full-access');
  assert.equal(d.shouldConfine, false);
  assert.equal(d.mustStillCheck, true, '不限制 ≠ 不审计');
  assert.match(d.reason, /仍然审计/);
});

test('★★ external 不包装，但仍然检查', () => {
  const d = decideConfine('external');
  assert.equal(d.shouldConfine, false, '外面已隔离，我方不包装');
  assert.equal(d.mustStillCheck, true, '但「该不该发生」仍是我们的判断');
  assert.match(d.reason, /仍然检查/);
});

test('★★★ 没有任何一档的 mustStillCheck 是 false', () => {
  /*
   * 这是本模块最核心的约束。若某档能不检查，
   * fail-closed 契约就被那个档开了后门。
   */
  const all: ExtendedSandboxMode[] = ['read-only', 'workspace-write', 'danger-full-access', 'external'];
  for (const m of all) {
    assert.equal(decideConfine(m).mustStillCheck, true, `${m} 不能免除检查`);
  }
});

// ── 与既有 fail-closed 的关系 ─────────────────────

test('★★ external 不问我方 provider', () => {
  const v = externalFailClosedView('external');
  assert.equal(v.asksProvider, false, '隔离在外部，不需要我方后端');
  assert.equal(v.closed, false, '不是「不可用」');
  assert.match(v.reason, /权限闸门与留痕仍生效/);
});

test('★ external 不被当成「不可用」', () => {
  /*
   * 〔为什么这条重要〕
   * 若返回 closed: true，第 4 档永远不可用 —— 那等于没实现。
   * 「不可用」与「不约束」是两件事。
   */
  assert.equal(externalFailClosedView('external').closed, false);
});

test('danger-full-access 不问 provider', () => {
  assert.equal(externalFailClosedView('danger-full-access').asksProvider, false);
});

test('前三档需要 provider 判定', () => {
  for (const m of ['read-only', 'workspace-write'] as const) {
    assert.equal(externalFailClosedView(m).asksProvider, true, `${m} 需要 provider`);
  }
});

// ── 策略校验 ──────────────────────────────────────

test('★ 合格的 external 策略通过', () => {
  const p: ExternalSandboxPolicy = {
    mode: 'external',
    isolationNote: '容器内运行，由 k8s NetworkPolicy + readOnlyRootFilesystem 隔离',
    workspaceRoot: '/work',
  };
  assert.doesNotThrow(() => assertExternalPolicy(p));
});

test('★ isolationNote 为空被拒', () => {
  const p: ExternalSandboxPolicy = { mode: 'external', isolationNote: '   ', workspaceRoot: '/w' };
  assert.throws(() => assertExternalPolicy(p), /isolationNote/);
});

test('★ 空 isolationNote 的错误说明为什么必填', () => {
  const p: ExternalSandboxPolicy = { mode: 'external', isolationNote: '', workspaceRoot: '/w' };
  assert.throws(
    () => assertExternalPolicy(p),
    (e: Error) => {
      assert.match(e.message, /只是一句话/);
      assert.match(e.message, /事后无法验证/);
      return true;
    },
  );
});

// ── 降级 ──────────────────────────────────────────

test('★ 降级：external 在包装层等同 danger-full-access', () => {
  assert.equal(toSandboxModeForConfine('external'), 'danger-full-access');
});

test('★ 降级：前三档原样返回', () => {
  assert.equal(toSandboxModeForConfine('read-only'), 'read-only');
  assert.equal(toSandboxModeForConfine('workspace-write'), 'workspace-write');
  assert.equal(toSandboxModeForConfine('danger-full-access'), 'danger-full-access');
});

test('★ 降级不丢语义：owner 仍按原模式算', () => {
  /*
   * 降级只在「包装决策」这一层用。
   * isolationOwner 仍应返回 external —— 否则留痕会写错「谁在隔离」。
   */
  assert.equal(isolationOwner('external'), 'external');
  const d = decideConfine('external');
  assert.match(d.reason, /外面已隔离/);
});

// ── 留痕 ──────────────────────────────────────────

test('★ 留痕记录四档的关键字段', () => {
  const t = makeExternalTrace('workspace-write', true);
  assert.equal(t.mode, 'workspace-write');
  assert.equal(t.owner, 'self');
  assert.equal(t.shouldConfine, true);
  assert.equal(t.mustStillCheck, true);
  assert.equal(t.checkedPermission, true);
});

test('★★ external 留痕带上 isolationNote', () => {
  const t = makeExternalTrace('external', true, '容器隔离');
  assert.equal(t.isolationNote, '容器隔离');
  assert.equal(t.owner, 'external');
  assert.equal(t.shouldConfine, false);
});

test('★★★ 没经过权限闸门 → 当场抛错（fail-closed 的最后一道）', () => {
  /*
   * 若静默返回，调用方会以为「检查过了」。
   * 那正是 fail-closed 契约被破坏的方式：不是拒绝，而是**假装做了**。
   */
  assert.throws(
    () => makeExternalTrace('external', false, '容器隔离'),
    /没有经过权限闸门/,
  );
});

test('★★ 没经过闸门时，前三档也抛错（不是只管第 4 档）', () => {
  for (const m of ['read-only', 'workspace-write', 'danger-full-access'] as const) {
    assert.throws(() => makeExternalTrace(m, false), /没有经过权限闸门/, `${m} 也该抛`);
  }
});

test('★★ external 缺 isolationNote 时留痕抛错', () => {
  assert.throws(() => makeExternalTrace('external', true), /缺 isolationNote/);
});

test('前三档不要求 isolationNote（空分支显式测）', () => {
  assert.doesNotThrow(() => makeExternalTrace('read-only', true));
});

test('★★ external 的留痕必须体现「仍然检查」', () => {
  const t = makeExternalTrace('external', true, '外部容器');
  assert.equal(t.mustStillCheck, true);
  assert.equal(t.checkedPermission, true);
  /* 两者都为 true 才能证明「不包装 ≠ 不检查」 */
});

// ── 与既有 sandbox-seam 共存的证明 ────────────────

test('★ 不修改既有 SandboxMode（纯增量）', async () => {
  const fs = await import('node:fs/promises');
  const seam = await fs.readFile('local/src/sandbox-seam.ts', 'utf8');
  /* 既有三档定义原样 */
  assert.match(
    seam,
    /export type SandboxMode = 'read-only' \| 'workspace-write' \| 'danger-full-access';/,
    '既有 SandboxMode 不该被改动',
  );
  assert.equal(seam.includes("'external'"), false, 'sandbox-seam 里不该出现 external');
});

test('★ 本模块只 import type（不改既有实现）', async () => {
  const fs = await import('node:fs/promises');
  const src = await fs.readFile('local/src/external-sandbox.ts', 'utf8');
  const imports = src.match(/^import .*$/gm) ?? [];
  for (const line of imports) {
    assert.match(line, /^import type/, `只该 import type，实际：${line}`);
  }
});
