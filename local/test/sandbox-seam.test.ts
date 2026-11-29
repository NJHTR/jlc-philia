/**
 * 沙箱 seam 测试（§17 第 1 步）。
 *
 * 重点不是"函数能跑"，而是**四条实测结论在类型/逻辑层面被钉住**：
 *   ① 默认模式是 read-only（§6.1，DSH 的故障安全默认）
 *   ② writableRoots 是**唯一**的可写根推导（§7.5 硬要求，防 fs 围栏与 shell 漂移）
 *   ③ 失败关闭：没有可用后端时不放行（§8.6 不变式 1）
 *   ④ 强制执行完整度：Windows ACL 自认 partial（§24 实测）
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve, sep } from 'node:path';

/**
 * 把测试里写的"逻辑路径"转成当前平台的绝对路径。
 *
 * 〔为什么需要〕本模块用 node:path 的 resolve/sep，它们是平台相关的。
 * 测试若写死 POSIX 风格（/work/proj），在 Windows 上期望值就对不上。
 */
function p(...segments: string[]): string {
  return resolve(sep, ...segments);
}

import {
  BACKEND_ENFORCEMENT,
  DEFAULT_NETWORK,
  DEFAULT_SANDBOX_MODE,
  SandboxUnavailableError,
  isUnderWritableRoot,
  mustFailClosed,
  selectBackend,
  writableRoots,
  type SandboxBackend,
  type SandboxPolicy,
} from '../src/sandbox-seam.js';

/** 造一个策略。 */
function policy(over: Partial<SandboxPolicy> = {}): SandboxPolicy {
  return {
    mode: 'workspace-write',
    workspaceRoot: p('work', 'proj'),
    ...over,
  };
}

// ══════════════════════════════════════════════════
// ★★ 默认模式必须是 read-only
// ══════════════════════════════════════════════════

test('★★ 默认模式是 read-only（故障安全）', () => {
  assert.equal(DEFAULT_SANDBOX_MODE, 'read-only');
});

test('★★ 默认网络策略是 deny', () => {
  assert.deepEqual(DEFAULT_NETWORK, { kind: 'deny' });
});

// ══════════════════════════════════════════════════
// ★★ writableRoots：唯一推导源
// ══════════════════════════════════════════════════

test('★★ read-only 时没有任何可写根', () => {
  const roots = writableRoots(policy({ mode: 'read-only' }));
  assert.deepEqual(roots, [], 'read-only 下工作区也不可写');
});

test('★★ danger-full-access 不返回可写根（表示不限制）', () => {
  /*
   * 〔为什么要区分"空数组"与"不限制"〕
   * read-only 的空数组意思是"什么都不能写"，
   * danger 的空数组意思是"不检查"。
   * 两者语义相反却都是空 —— 所以调用方必须**同时看 mode**，
   * 不能只看 roots.length。这条测试就是钉住这个约定。
   */
  assert.deepEqual(writableRoots(policy({ mode: 'danger-full-access' })), []);
  assert.equal(policy({ mode: 'danger-full-access' }).mode, 'danger-full-access');
});

test('★ workspace-write 只返回工作区根', () => {
  const roots = writableRoots(policy());
  assert.equal(roots.length, 1);
  assert.deepEqual(roots, [p('work', 'proj')]);
});

test('★ 额外可写根被加入', () => {
  const roots = writableRoots(policy({ extraWritableRoots: [p('tmp', 'jlc-1')] }));
  assert.equal(roots.length, 2);
  assert.ok(roots.includes(p('tmp', 'jlc-1')));
});

test('★★ 重复的可写根被去重', () => {
  const base = p('work', 'proj');
  const roots = writableRoots(
    policy({ extraWritableRoots: [base, base + sep, base + sep + '.' + sep] }),
  );
  assert.equal(roots.length, 1, '同一目录的三种写法必须去重成一个');
});

test('★★ 空根被过滤（不产出空字符串根）', () => {
  /*
   * 〔这是一个真 bug，本轮修掉〕
   * 原来 `writableRoots({ workspaceRoot: '' })` 返回 `['']` ——
   * 列表里有个空字符串根。
   *
   * 后果：`isUnderWritableRoot` 里靠 `if (root === '') continue` 兜住了，
   * 所以"碰巧"没错。但那是**两个缺陷互相掩盖**：
   * 一旦有人去掉那个跳过，空根会变成"匹配一切"或"什么都不匹配"，
   * 取决于实现细节 —— 两种都危险。
   *
   * 修法：在 writableRoots 里就过滤，返回值语义干净：
   * 要么真实路径，要么空列表。
   */
  assert.deepEqual(writableRoots(policy({ workspaceRoot: '' })), []);
});

test('★ 额外可写根里的空串也被过滤', () => {
  const roots = writableRoots(
    policy({ extraWritableRoots: ['', p('tmp')] }),
  );
  assert.ok(!roots.includes(''), '不能有空根');
  assert.equal(roots.length, 2, '工作区根 + tmp');
});

test('★ 尾斜杠被规范化', () => {
  const roots = writableRoots(policy({ workspaceRoot: p('work', 'proj') + sep }));
  assert.deepEqual(roots, [p('work', 'proj')]);
});

// ══════════════════════════════════════════════════
// ★★ isUnderWritableRoot：off-by-one 陷阱
// ══════════════════════════════════════════════════

test('★★ /work 不包含 /workspace/x（前缀陷阱）', () => {
  /*
   * 〔这是最经典的路径校验漏洞〕
   * 用 startsWith(root) 会把 /workspace/x 判成"在 /work 内"。
   * 必须用 root + sep 比较。
   */
  assert.equal(isUnderWritableRoot(p('workspace', 'x'), [p('work')]), false);
  assert.equal(isUnderWritableRoot(p('work', 'x'), [p('work')]), true);
});

test('★ 根目录自身算在内', () => {
  assert.equal(isUnderWritableRoot(p('work'), [p('work')]), true);
});

test('★ 多个根都能命中', () => {
  const roots = [p('a'), p('b')];
  assert.equal(isUnderWritableRoot(p('a', 'x'), roots), true);
  assert.equal(isUnderWritableRoot(p('b', 'y'), roots), true);
  assert.equal(isUnderWritableRoot(p('c', 'z'), roots), false);
});

test('★ 空根列表不命中任何路径', () => {
  assert.equal(isUnderWritableRoot(p('work', 'x'), []), false);
});

// ══════════════════════════════════════════════════
// ★★ 强制执行完整度：Windows 必须自认 partial
// ══════════════════════════════════════════════════

test('★★ Windows 受限令牌自认 partial（§24 实测：设备对象不受 ACL 约束）', () => {
  assert.equal(BACKEND_ENFORCEMENT['windows-restricted-token'], 'partial');
});

test('★★ Windows 专用账号也取 partial（未单独实测，保守）', () => {
  assert.equal(BACKEND_ENFORCEMENT['windows-elevated-account'], 'partial');
});

test('★ macOS Seatbelt 与 Linux bwrap 是 full', () => {
  assert.equal(BACKEND_ENFORCEMENT['macos-seatbelt'], 'full');
  assert.equal(BACKEND_ENFORCEMENT['linux-bwrap'], 'full');
});

test('★ 旧 Landlock 是 partial', () => {
  assert.equal(BACKEND_ENFORCEMENT['linux-landlock'], 'partial');
});

test('★★ 进程内 fs 围栏是 partial（不是内核边界）', () => {
  assert.equal(BACKEND_ENFORCEMENT['fs-fence'], 'partial');
});

// ══════════════════════════════════════════════════
// ★ 后端选择
// ══════════════════════════════════════════════════

test('★ Windows：未装账号 → 受限令牌', () => {
  const sel = selectBackend({
    platform: 'win32',
    elevatedAccountsInstalled: false,
    available: new Set<SandboxBackend>(['windows-restricted-token']),
  });
  assert.equal(sel.backend, 'windows-restricted-token');
  assert.equal(sel.unrestricted, false);
});

test('★ Windows：装了账号且可用 → 优先专用账号', () => {
  const sel = selectBackend({
    platform: 'win32',
    elevatedAccountsInstalled: true,
    available: new Set<SandboxBackend>(['windows-restricted-token', 'windows-elevated-account']),
  });
  assert.equal(sel.backend, 'windows-elevated-account');
});

test('★★ Windows：都不可用 → backend=none 且不标 unrestricted', () => {
  const sel = selectBackend({
    platform: 'win32',
    elevatedAccountsInstalled: false,
    available: new Set<SandboxBackend>(),
  });
  assert.equal(sel.backend, 'none');
  assert.equal(sel.unrestricted, false, '不可用不等于"允许裸跑"');
});

test('★ preference=forbid → backend=none 且标 unrestricted', () => {
  const sel = selectBackend(
    { platform: 'win32', elevatedAccountsInstalled: false, available: new Set() },
    'forbid',
  );
  assert.equal(sel.backend, 'none');
  assert.equal(sel.unrestricted, true);
});

test('★ Linux：bwrap 优先于 Landlock', () => {
  const sel = selectBackend({
    platform: 'linux',
    elevatedAccountsInstalled: false,
    available: new Set<SandboxBackend>(['linux-landlock', 'linux-bwrap']),
  });
  assert.equal(sel.backend, 'linux-bwrap');
});

// ══════════════════════════════════════════════════
// ★★ 失败关闭
// ══════════════════════════════════════════════════

test('★★ require + 没有后端 → 失败关闭', () => {
  const sel = selectBackend({
    platform: 'win32',
    elevatedAccountsInstalled: false,
    available: new Set(),
  });
  const r = mustFailClosed(sel, 'require', 'workspace-write');
  assert.equal(r.closed, true);
});

test('★★ require + 只有 partial 后端 → 失败关闭', () => {
  /*
   * 〔为什么〕"需要绝对边界"的消费方不能接受 partial。
   * DSH："需要绝对边界的消费方可以拒绝或向上暴露它们。"
   */
  const sel = selectBackend({
    platform: 'win32',
    elevatedAccountsInstalled: false,
    available: new Set<SandboxBackend>(['windows-restricted-token']),
  });
  const r = mustFailClosed(sel, 'require', 'workspace-write');
  assert.equal(r.closed, true);
});

test('★ auto + partial 后端 → 不关闭（但完整度会报告为 partial）', () => {
  const sel = selectBackend({
    platform: 'win32',
    elevatedAccountsInstalled: false,
    available: new Set<SandboxBackend>(['windows-restricted-token']),
  });
  const r = mustFailClosed(sel, 'auto', 'workspace-write');
  assert.equal(r.closed, false);
});

test('★★ danger-full-access 不咨询 provider（不失败关闭）', () => {
  /*
   * DSH："danger-full-access 是显式无约束模式，不是更宽的沙箱 profile。"
   * 咨询 provider 会让"没有 runner"变成"不能全开"——语义颠倒。
   */
  const sel = selectBackend({
    platform: 'win32',
    elevatedAccountsInstalled: false,
    available: new Set(),
  });
  const r = mustFailClosed(sel, 'require', 'danger-full-access');
  assert.equal(r.closed, false);
});

// ══════════════════════════════════════════════════
// ★ SandboxUnavailableError
// ══════════════════════════════════════════════════

test('★ SandboxUnavailableError 带上尝试过的后端', () => {
  const e = new SandboxUnavailableError([
    { backend: 'windows-restricted-token', reason: 'CreateRestrictedToken 失败' },
  ]);
  assert.equal(e.name, 'SandboxUnavailableError');
  assert.equal(e.attempts.length, 1);
  assert.match(e.message, /windows-restricted-token/);
});

test('★ 没有尝试记录时消息也可读', () => {
  const e = new SandboxUnavailableError([]);
  assert.match(e.message, /没有可用后端/);
});
