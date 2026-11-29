/**
 * 文件围栏测试（§17 第 4 步，验收 18）。
 *
 * 三组要害：
 *   ① **与沙箱共享规则** —— 同一条路径在围栏与权限判定里结论必须一致
 *   ② **符号链接逃逸** —— 词法上在根内、实际在根外，必须被 realpath 发现
 *   ③ **rename 检查两个路径** —— 只查源是漏洞
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';

import {
  createFileFence,
  fencePolicyOf,
  type FileFence,
  type FenceRequest,
} from '../src/file-fence.js';
import { DEFAULT_DENY_WRITE, checkAction, matchesAny } from '../src/permission-check.js';
import { writableRoots, type SandboxPolicy } from '../src/sandbox-seam.js';

/** 造一个真实的工作区目录（围栏需要真实文件系统来做 realpath）。 */
function makeWorkspace(): { root: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'fence-'));
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, 'src', 'app.ts'), 'export {}', 'utf8');
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function policyOf(root: string, mode: SandboxPolicy['mode'] = 'workspace-write'): SandboxPolicy {
  return { mode, workspaceRoot: root };
}

function check(fence: FileFence, req: FenceRequest, policy: SandboxPolicy): string {
  const r = fence.check(req, policy);
  return r.kind;
}

// ══════════════════════════════════════════════════
// 基本允许与拒绝
// ══════════════════════════════════════════════════

test('★★ 工作区内写 → allow', () => {
  const { root, cleanup } = makeWorkspace();
  try {
    const fence = createFileFence();
    const r = fence.check({ op: 'write', target: 'src/app.ts' }, policyOf(root));
    assert.equal(r.kind, 'allow');
    if (r.kind === 'allow') {
      assert.ok(r.normalized.startsWith(resolve(root)), '返回值必须是绝对路径');
    }
  } finally {
    cleanup();
  }
});

test('★★ 工作区外写 → deny（outside-writable-root）', () => {
  const { root, cleanup } = makeWorkspace();
  try {
    const fence = createFileFence();
    const r = fence.check(
      { op: 'write', target: join(tmpdir(), 'outside.txt') },
      policyOf(root),
    );
    assert.equal(r.kind, 'deny');
    if (r.kind === 'deny') assert.equal(r.reason, 'outside-writable-root');
  } finally {
    cleanup();
  }
});

test('★★ ../ 逃逸 → deny', () => {
  const { root, cleanup } = makeWorkspace();
  try {
    const fence = createFileFence();
    const r = fence.check({ op: 'write', target: '../escape.txt' }, policyOf(root));
    assert.equal(r.kind, 'deny');
  } finally {
    cleanup();
  }
});

test('★★ read-only 模式 → 一律 deny', () => {
  const { root, cleanup } = makeWorkspace();
  try {
    const fence = createFileFence();
    const r = fence.check({ op: 'write', target: 'src/app.ts' }, policyOf(root, 'read-only'));
    assert.equal(r.kind, 'deny');
    if (r.kind === 'deny') assert.equal(r.reason, 'read-only-mode');
  } finally {
    cleanup();
  }
});

test('★ danger-full-access → allow（不检查）', () => {
  const { root, cleanup } = makeWorkspace();
  try {
    const fence = createFileFence();
    const r = fence.check(
      { op: 'write', target: join(tmpdir(), 'anything.txt') },
      policyOf(root, 'danger-full-access'),
    );
    assert.equal(r.kind, 'allow');
  } finally {
    cleanup();
  }
});

// ══════════════════════════════════════════════════
// ★★ 验收 18：与沙箱共享规则
// ══════════════════════════════════════════════════

test('★★ 验收 18：围栏与权限判定对 .git 的结论一致', () => {
  const { root, cleanup } = makeWorkspace();
  try {
    const fence = createFileFence();
    const policy = policyOf(root);

    const fenceVerdict = check(fence, { op: 'write', target: '.git/config' }, policy);
    const permVerdict = checkAction({
      workspaceAuthorized: true,
      workspace: { defaultAccess: 'read-write' },
      writePath: '.git/config',
    }).kind;

    assert.equal(fenceVerdict, 'deny');
    assert.equal(permVerdict, 'forbidden', '两条路必须都拒绝');
  } finally {
    cleanup();
  }
});

test('★★ 验收 18：围栏用的 deny 规则就是 DEFAULT_DENY_WRITE（同一份常量）', () => {
  /*
   * 〔怎么证明"共享"而不是"各写一份"〕
   * 改 DEFAULT_DENY_WRITE 的内容，围栏的行为必须跟着变。
   * 这里不真的改常量（会污染别的测试），而是断言：
   * 围栏拒绝的规则名 `rule` 必须能在 DEFAULT_DENY_WRITE 里找到。
   */
  const { root, cleanup } = makeWorkspace();
  try {
    const fence = createFileFence();
    const r = fence.check({ op: 'write', target: 'app/.env' }, policyOf(root));
    assert.equal(r.kind, 'deny');
    if (r.kind === 'deny') {
      assert.ok(
        DEFAULT_DENY_WRITE.includes(r.rule ?? ''),
        `围栏报的规则 ${String(r.rule)} 必须来自 DEFAULT_DENY_WRITE`,
      );
    }
  } finally {
    cleanup();
  }
});

test('★★ 验收 18：围栏的根就是 writableRoots() 的输出', () => {
  const { root, cleanup } = makeWorkspace();
  try {
    const fence = createFileFence();
    const policy = policyOf(root);
    const roots = writableRoots(policy);

    // 根内 → allow
    const inside = fence.check({ op: 'write', target: 'src/app.ts' }, policy);
    assert.equal(inside.kind, 'allow');

    // 根外 → deny
    const outside = fence.check({ op: 'write', target: join(tmpdir(), 'x') }, policy);
    assert.equal(outside.kind, 'deny');

    assert.ok(roots.length > 0, 'workspace-write 必须有可写根');
  } finally {
    cleanup();
  }
});

test('★★ 共享的 glob 匹配：围栏命中与 matchesAny 一致', () => {
  const { root, cleanup } = makeWorkspace();
  try {
    const fence = createFileFence();
    const rel = 'node_modules/pkg/index.js';
    const r = fence.check({ op: 'write', target: rel }, policyOf(root));
    assert.equal(r.kind, 'deny');
    assert.notEqual(matchesAny(rel, DEFAULT_DENY_WRITE), null);
  } finally {
    cleanup();
  }
});

// ══════════════════════════════════════════════════
// ★★ 符号链接逃逸
// ══════════════════════════════════════════════════

test('★★ 符号链接指向根外 → deny（realpath 兜底）', () => {
  /*
   * 〔这是 fs 围栏唯一能发现符号链接的地方〕
   * `工作区/link-out` 词法上在根内，实际指向 tmpdir。
   * 只做字符串前缀比较会放过它 —— 必须 realpath。
   */
  const { root, cleanup } = makeWorkspace();
  const outsideDir = mkdtempSync(join(tmpdir(), 'fence-outside-'));
  try {
    const linkPath = join(root, 'link-out');
    try {
      symlinkSync(outsideDir, linkPath, 'junction');
    } catch {
      // 某些环境禁止建链接 —— 跳过而不是假通过
      return;
    }

    const fence = createFileFence();
    const r = fence.check({ op: 'write', target: 'link-out/evil.txt' }, policyOf(root));
    assert.equal(r.kind, 'deny', '符号链接逃逸必须被拒');
    if (r.kind === 'deny') assert.equal(r.reason, 'outside-writable-root');
  } finally {
    rmSync(outsideDir, { recursive: true, force: true });
    cleanup();
  }
});

test('★ 关掉 realpath 时符号链接逃逸会被放过（说明这一层必要）', () => {
  const { root, cleanup } = makeWorkspace();
  const outsideDir = mkdtempSync(join(tmpdir(), 'fence-outside2-'));
  try {
    const linkPath = join(root, 'link-out');
    try {
      symlinkSync(outsideDir, linkPath, 'junction');
    } catch {
      return;
    }
    const noRealpath = createFileFence({ useRealpath: false });
    const r = noRealpath.check({ op: 'write', target: 'link-out/evil.txt' }, policyOf(root));
    /*
     * 〔这条断言的意义〕它证明 realpath 是**必需**的，不是"额外保险"。
     * 如果这条变成了 deny（即词法就能挡住），那说明别的地方也在挡 ——
     * 那时要重新审视这个测试的前提。
     */
    assert.equal(r.kind, 'allow', '关掉 realpath 后词法层面确实拦不住');
  } finally {
    rmSync(outsideDir, { recursive: true, force: true });
    cleanup();
  }
});

// ══════════════════════════════════════════════════
// ★★ rename 检查两个路径
// ══════════════════════════════════════════════════

test('★★ rename 缺 from → deny（调用方 bug 按拒绝处理）', () => {
  const { root, cleanup } = makeWorkspace();
  try {
    const fence = createFileFence();
    const r = fence.check({ op: 'rename', target: 'src/b.ts' }, policyOf(root));
    assert.equal(r.kind, 'deny');
  } finally {
    cleanup();
  }
});

test('★★ rename 源在根外 → deny（只查目标会漏）', () => {
  /*
   * 〔这是 §7.8 的核心〕
   * rename = 删除源 + 创建目标。只检查目标，就等于允许
   * "把工作区外的文件搬进来" —— 那是读+写两个越界。
   */
  const { root, cleanup } = makeWorkspace();
  try {
    const outsideFile = join(tmpdir(), 'rename-src.txt');
    writeFileSync(outsideFile, 'x', 'utf8');
    const fence = createFileFence();
    const r = fence.check(
      { op: 'rename', from: outsideFile, target: 'src/stolen.ts' },
      policyOf(root),
    );
    assert.equal(r.kind, 'deny');
    if (r.kind === 'deny') assert.equal(r.reason, 'outside-writable-root');
    rmSync(outsideFile, { force: true });
  } finally {
    cleanup();
  }
});

test('★★ rename 目标在根外 → deny', () => {
  const { root, cleanup } = makeWorkspace();
  try {
    const fence = createFileFence();
    const r = fence.check(
      { op: 'rename', from: 'src/app.ts', target: join(tmpdir(), 'escaped.ts') },
      policyOf(root),
    );
    assert.equal(r.kind, 'deny');
  } finally {
    cleanup();
  }
});

test('★ rename 两边都在根内 → allow', () => {
  const { root, cleanup } = makeWorkspace();
  try {
    const fence = createFileFence();
    const r = fence.check(
      { op: 'rename', from: 'src/app.ts', target: 'src/app2.ts' },
      policyOf(root),
    );
    assert.equal(r.kind, 'allow');
  } finally {
    cleanup();
  }
});

test('★★ rename 源命中 deny 规则 → deny', () => {
  const { root, cleanup } = makeWorkspace();
  try {
    mkdirSync(join(root, '.git'), { recursive: true });
    writeFileSync(join(root, '.git', 'config'), 'x', 'utf8');
    const fence = createFileFence();
    const r = fence.check(
      { op: 'rename', from: '.git/config', target: 'src/config.bak' },
      policyOf(root),
    );
    assert.equal(r.kind, 'deny');
  } finally {
    cleanup();
  }
});

// ══════════════════════════════════════════════════
// 其他边界
// ══════════════════════════════════════════════════

test('★★ 目标是工作区根本身 → deny（不能整体覆盖）', () => {
  const { root, cleanup } = makeWorkspace();
  try {
    const fence = createFileFence();
    const r = fence.check({ op: 'write', target: '.' }, policyOf(root));
    assert.equal(r.kind, 'deny');
    if (r.kind === 'deny') assert.equal(r.reason, 'is-root-itself');
  } finally {
    cleanup();
  }
});

test('★ workspace-write 但没有可写根 → deny（策略矛盾时拒绝而非放行）', () => {
  /*
   * 〔这个测试的前提原来是错的〕
   * 我原来用 `workspaceRoot: ''` 想造出"没有可写根"，
   * 但 `resolve('')` 会返回 **cwd**，于是可写根变成 cwd —— 不是空。
   * 破坏验证第 ⑥ 条因此抓不到（它破坏的是"空根 → 放行"这条分支，
   * 而那条分支根本没被走到）。
   *
   * 真正能造出"没有可写根"的场景是：**read-only 之外的模式**里
   * 根被过滤成空 —— 现在 writableRoots 会过滤空串，
   * 所以 `workspaceRoot: ''` 确实返回空数组了（本轮已修）。
   * 这里保留断言，并补一条**直接断言 writableRoots 为空**的检查，
   * 让前提可见而不是隐含。
   */
  const { root, cleanup } = makeWorkspace();
  try {
    const policy = { mode: 'workspace-write', workspaceRoot: '' } as const;
    assert.deepEqual(writableRoots(policy), [], '前提：可写根必须为空');

    const fence = createFileFence();
    const r = fence.check({ op: 'write', target: 'src/app.ts' }, policy);
    assert.equal(r.kind, 'deny');
    if (r.kind === 'deny') assert.equal(r.reason, 'outside-writable-root');
  } finally {
    cleanup();
  }
});

test('★ 额外 denyWrite 生效', () => {
  const { root, cleanup } = makeWorkspace();
  try {
    const fence = createFileFence({ denyWrite: ['generated/**'] });
    const r = fence.check({ op: 'write', target: 'generated/x.ts' }, policyOf(root));
    assert.equal(r.kind, 'deny');
    if (r.kind === 'deny') assert.equal(r.rule, 'generated/**');
  } finally {
    cleanup();
  }
});

test('★ fencePolicyOf 合并工作区与 agent 的 deny', () => {
  const p = fencePolicyOf(
    { mode: 'workspace-write', workspaceRoot: '/w' },
    { defaultAccess: 'read-write', denyWrite: ['a/**'] },
    { denyWrite: ['b/**'] },
  );
  assert.deepEqual(p.denyWrite, ['a/**', 'b/**']);
});

test('★ fencePolicyOf 不覆盖 base 的 mode', () => {
  const p = fencePolicyOf(
    { mode: 'read-only', workspaceRoot: '/w' },
    { defaultAccess: 'read-write' },
  );
  assert.equal(p.mode, 'read-only', 'mode 属于 base，不能被策略覆盖');
});

test('★ 新建文件（目标不存在）也能判定', () => {
  const { root, cleanup } = makeWorkspace();
  try {
    const fence = createFileFence();
    const r = fence.check({ op: 'create', target: 'src/new/deep/file.ts' }, policyOf(root));
    /*
     * 父目录不存在时 realpath 会失败 → 走词法兜底。
     * 判定仍应基于可写根，而不是因为"realpath 失败"就拒绝。
     */
    assert.equal(r.kind, 'allow');
  } finally {
    cleanup();
  }
});
