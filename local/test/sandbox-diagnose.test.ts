/**
 * 沙箱诊断与自修复（§17 第 45 步，设计 §9.4）。
 *
 * ★★★ 三条设计里最容易踩的坑：
 *   ① deny ACE 的存在本身**不能**确立因果
 *   ② 必须非受限运行（本模块只判定，不执行）
 *   ③ 信任 `verification`，不信 `completed`
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  NEVER_DO,
  diagnose,
  formatReport,
  isWithinAllowRoot,
  repairSucceeded,
  violatesNeverDo,
} from '../src/sandbox-diagnose.js';

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'diag-'));
  const ws = join(root, 'ws');
  mkdirSync(ws, { recursive: true });
  const sub = join(ws, 'a', 'b');
  mkdirSync(sub, { recursive: true });
  return { root, ws, sub, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

// ══════════════════════════════════════════════════
// ★★★ deny ACE 不能确立因果（设计里最强调的一条）
// ══════════════════════════════════════════════════

test('★★★ 预期的 deny ACE 不修（即使看到了）', () => {
  /*
   * 〔设计原文〕
   * "deny ACE 的存在本身不能确立因果。
   *  DSH 的 S-1-4-* 授权与 Everyone 的 DeleteSubdirectoriesAndFiles deny
   *  是预期的，不是冲突。"
   *
   * 〔为什么这条最重要〕
   * 看到 deny 就"修掉"，等于**拆掉安全边界** —— 那是把安全机制当 bug。
   */
  const s = setup();
  try {
    const r = diagnose({
      path: s.ws,
      allowRoot: s.ws,
      denyAces: [{ path: s.ws, sid: 'S-1-4-1', isExpected: true }],
    });
    const deny = r.findings.find((f) => f.kind === 'deny-ace-present');
    assert.notEqual(deny, undefined);
    assert.equal(deny?.actionable, false, '预期的 deny ACE 不该被修');
    assert.equal(r.repairs.length, 0);
  } finally {
    s.cleanup();
  }
});

test('★★★ 即使 deny ACE "看起来不是预期的"，也不自动修', () => {
  /*
   * 〔为什么〕
   * "绝不"清单里有 `delete-deny-ace`。
   * 即使 deny 真的造成了问题，删除它也要**人工确认** ——
   * 那不是诊断工具该自动做的事。
   */
  const s = setup();
  try {
    const r = diagnose({
      path: s.ws,
      allowRoot: s.ws,
      denyAces: [{ path: s.ws, sid: 'S-1-5-21-x', isExpected: false }],
    });
    const deny = r.findings.find((f) => f.kind === 'deny-ace-present');
    assert.equal(deny?.actionable, false);
    assert.equal(r.repairs.length, 0, '不该产出任何删除 deny 的动作');
  } finally {
    s.cleanup();
  }
});

// ══════════════════════════════════════════════════
// ★★★ 「绝不」清单在代码里可检查
// ══════════════════════════════════════════════════

test('★★★ 两种允许的修复动作都不踩"绝不"清单', () => {
  assert.equal(violatesNeverDo({ kind: 'grant-current-user-full-control', path: 'x' }), null);
  assert.equal(
    violatesNeverDo({ kind: 'remove-foreign-package-ace', path: 'x', sid: 'S-1-15-2-1' }),
    null,
  );
});

test('★★★ "绝不"清单有四项（与设计一致）', () => {
  assert.deepEqual([...NEVER_DO], [
    'edit-acl-textually',
    'change-owner',
    'delete-deny-ace',
    'replace-children-permissions',
  ]);
});

// ══════════════════════════════════════════════════
// ★★★ 信任 verification 而非 completed
// ══════════════════════════════════════════════════

test('★★★ completed=true 但 verified=false → 判为失败', () => {
  /*
   * 〔为什么这条最关键〕
   * `SetNamedSecurityInfoW` 返回成功**不代表**权限真的变了。
   * 若判成成功，调用方会继续用一个实际没权限的目录，
   * 然后在别处**神秘失败** —— 那时没人会想到是这里。
   */
  assert.equal(repairSucceeded({ completed: true, verified: false, observed: 'DACL 未变' }), false);
});

test('★★★ verified=true 才算成功（completed 是什么都不影响）', () => {
  assert.equal(repairSucceeded({ completed: false, verified: true, observed: 'ok' }), true);
  assert.equal(repairSucceeded({ completed: true, verified: true, observed: 'ok' }), true);
});

// ══════════════════════════════════════════════════
// ★★ --allow-root 边界
// ══════════════════════════════════════════════════

test('★★★ allow-root 本身允许', () => {
  assert.equal(isWithinAllowRoot('C:\\ws', 'C:\\ws'), true);
});

test('★★★ 严格在内部允许', () => {
  assert.equal(isWithinAllowRoot('C:\\ws\\a\\b', 'C:\\ws'), true);
});

test('★★★ 父目录不允许', () => {
  assert.equal(isWithinAllowRoot('C:\\', 'C:\\ws'), false);
});

test('★★★ 兄弟目录不允许', () => {
  assert.equal(isWithinAllowRoot('C:\\ws2', 'C:\\ws'), false);
});

test('★★★ 前缀相同但不同目录不允许（C:\\ws vs C:\\ws2）', () => {
  /*
   * 〔为什么这条单独测〕
   * 朴素的 `startsWith` 会把 `C:\\ws2` 判成在 `C:\\ws` 内。
   * 必须按分隔符比较。
   */
  assert.equal(isWithinAllowRoot('C:\\ws2\\x', 'C:\\ws'), false);
});

test('★★ 相对路径按 cwd 解析', () => {
  const r = isWithinAllowRoot('.', '.');
  assert.equal(r, true);
});

// ══════════════════════════════════════════════════
// ★★★ 诊断的整体行为
// ══════════════════════════════════════════════════

test('★★★ 路径不存在 → stop，不尝试修复', () => {
  const s = setup();
  try {
    const r = diagnose({ path: join(s.ws, 'nope'), allowRoot: s.ws });
    assert.equal(r.nextAction, 'stop');
    assert.equal(r.repairs.length, 0);
    assert.equal(r.findings[0]?.kind, 'missing-dir');
  } finally {
    s.cleanup();
  }
});

test('★★★ 对象不是目录 → stop', () => {
  const s = setup();
  try {
    const f = join(s.ws, 'file.txt');
    writeFileSync(f, 'x');
    const r = diagnose({ path: f, allowRoot: s.ws });
    assert.equal(r.nextAction, 'stop');
    assert.equal(r.findings[0]?.kind, 'not-a-directory');
  } finally {
    s.cleanup();
  }
});

test('★★★ 对象不是目录时，即使有可修项也必须停（不产出修复）', () => {
  /*
   * 〔这条测试为什么存在〕
   * 破坏"非目录 → return"抓不到 —— 因为原测试没传 ACL 观察，
   * 删掉 return 后行为恰好相同（循环一次都不跑）。
   *
   * 这里**故意传一个可修的 missingWriteDac**：
   *   · 正确行为：立刻停 → repairs = 0
   *   · 破坏后：继续诊断 → repairs = 1, nextAction = verify-original → 挂
   *
   * 〔为什么"非目录就该停"是对的〕
   * 设计 §9.4 的修复对象是**目录**。
   * 对一个文件做递归权限修改超出授权范围。
   */
  const s = setup();
  try {
    const f = join(s.ws, 'file.txt');
    writeFileSync(f, 'x');
    const r = diagnose({
      path: f,
      allowRoot: s.ws,
      missingWriteDac: [s.sub],
    });
    assert.equal(r.nextAction, 'stop');
    assert.equal(r.repairs.length, 0, '非目录时不该产出任何修复动作');
  } finally {
    s.cleanup();
  }
});

test('★★★ 对象在 allow-root 外 → stop + 拒绝理由', () => {
  const s = setup();
  try {
    const r = diagnose({ path: s.ws, allowRoot: s.sub });
    assert.equal(r.nextAction, 'stop');
    assert.ok(r.refused.some((x) => x.includes('allow-root')));
  } finally {
    s.cleanup();
  }
});

test('★★★ 缺 WRITE_DAC → 产出补 ACE 的动作', () => {
  const s = setup();
  try {
    const r = diagnose({
      path: s.ws,
      allowRoot: s.ws,
      missingWriteDac: [s.sub],
    });
    assert.equal(r.repairs.length, 1);
    assert.equal(r.repairs[0]?.kind, 'grant-current-user-full-control');
    assert.equal(r.repairs[0]?.path, s.sub);
    assert.equal(r.nextAction, 'verify-original');
  } finally {
    s.cleanup();
  }
});

test('★★★ 外来包 ACE → 产出移除动作', () => {
  const s = setup();
  try {
    const r = diagnose({
      path: s.ws,
      allowRoot: s.ws,
      foreignPackageAces: [{ path: s.ws, sid: 'S-1-15-2-1234567890-1234567890' }],
    });
    assert.equal(r.repairs.length, 1);
    assert.equal(r.repairs[0]?.kind, 'remove-foreign-package-ace');
  } finally {
    s.cleanup();
  }
});

test('★★★ 非 S-1-15-2-* 的 ACE 不修（可能是有意授权）', () => {
  const s = setup();
  try {
    const r = diagnose({
      path: s.ws,
      allowRoot: s.ws,
      foreignPackageAces: [{ path: s.ws, sid: 'S-1-5-21-something' }],
    });
    assert.equal(r.repairs.length, 0, '非包 SID 不该自动移除');
    assert.ok(r.refused.some((x) => x.includes('不是外来包 SID')));
  } finally {
    s.cleanup();
  }
});

test('★★★ allow-root 外的 WRITE_DAC 修复被拒', () => {
  const s = setup();
  try {
    const r = diagnose({
      path: s.ws,
      allowRoot: s.ws,
      missingWriteDac: [s.root], // 父目录，在 allow-root 外
    });
    assert.equal(r.repairs.length, 0);
    assert.ok(r.refused.some((x) => x.includes('allow-root')));
    assert.equal(r.nextAction, 'restore-pending-then-stop');
  } finally {
    s.cleanup();
  }
});

// ══════════════════════════════════════════════════
// ★★ 报告可读
// ══════════════════════════════════════════════════

test('★★ formatReport 列出观察、修复、拒绝与 nextAction', () => {
  const s = setup();
  try {
    const r = diagnose({
      path: s.ws,
      allowRoot: s.ws,
      missingWriteDac: [s.sub],
      denyAces: [{ path: s.ws, sid: 'S-1-4-1', isExpected: true }],
    });
    const text = formatReport(r);
    assert.match(text, /missing-write-dac/);
    assert.match(text, /deny-ace-present/);
    assert.match(text, /计划修复/);
    assert.match(text, /nextAction/);
  } finally {
    s.cleanup();
  }
});
