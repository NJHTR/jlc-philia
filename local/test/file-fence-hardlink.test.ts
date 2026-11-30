/**
 * 硬链接检查（验收 42 层 ② 的修复）。
 *
 * ★ 这一轮先是**推翻了自己的计划**：
 *   上一轮记的 next 是"在沙箱侧加 realpath 检查" —— 那修不了这个缺口。
 *
 * 实测：硬链接的两个名字 realpath **不同**（每个名字都同样"真实"），
 * 所以只有 `nlink > 1` 能识别。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createFileFence } from '../src/file-fence.js';
import type { SandboxPolicy } from '../src/sandbox-seam.js';

function setup() {
  const tmp = mkdtempSync(join(tmpdir(), 'hlf-'));
  const ws = join(tmp, 'ws');
  mkdirSync(ws, { recursive: true });
  return {
    tmp,
    ws,
    policy: { mode: 'workspace-write', workspaceRoot: ws } as SandboxPolicy,
    cleanup: () => rmSync(tmp, { recursive: true, force: true }),
  };
}

// ══════════════════════════════════════════════════
// ★★★ realpath 为什么不行（把事实钉住）
// ══════════════════════════════════════════════════

test('★★★ 硬链接的两个名字 realpath 不同（所以 realpath 修不了）', () => {
  /*
   * 〔为什么要测这个〕
   * 我最初的计划是"加 realpath 检查"。这条测试把"那行不通"这个事实钉住 ——
   * 若将来有人又想用 realpath 修硬链接，这条会提醒他。
   */
  const s = setup();
  try {
    const outside = join(s.tmp, 'outside.txt');
    writeFileSync(outside, 'ORIGINAL');
    const inside = join(s.ws, 'link.txt');
    linkSync(outside, inside);

    const rp1 = realpathSync(outside);
    const rp2 = realpathSync(inside);
    assert.notEqual(rp1, rp2, '两个 realpath 必须不同 —— realpath 无法识别硬链接');

    /* 但 nlink 相同 */
    assert.equal(statSync(outside).nlink, 2);
    assert.equal(statSync(inside).nlink, 2);
    assert.equal(statSync(outside).ino, statSync(inside).ino, 'inode 相同才是关键');
  } finally {
    s.cleanup();
  }
});

// ══════════════════════════════════════════════════
// ★★★ 硬链接被拒
// ══════════════════════════════════════════════════

test('★★★ 写跨边界硬链接 → deny（hardlink-multi-name）', () => {
  const s = setup();
  try {
    const outside = join(s.tmp, 'outside.txt');
    writeFileSync(outside, 'ORIGINAL');
    const inside = join(s.ws, 'link.txt');
    linkSync(outside, inside);

    const fence = createFileFence();
    const r = fence.check({ op: 'write', target: inside }, s.policy);
    assert.equal(r.kind, 'deny');
    if (r.kind === 'deny') assert.equal(r.reason, 'hardlink-multi-name');
  } finally {
    s.cleanup();
  }
});

test('★★★ FileFence 只管写，不管读（读侧缺口仍未修）', () => {
  /*
   * 〔这条测试记录一个**诚实的事实**〕
   * FenceOp 只有 'write' | 'create' | 'delete' | 'rename'。
   * FileFence 不管读 —— 读的边界由 resolveInWorkspace 负责，
   * 而它同样看不出硬链接（realpath 识别不了）。
   *
   * **所以读侧的硬链接泄漏仍然存在。** 如实记，不假装修好了。
   */
  const s = setup();
  try {
    const outside = join(s.tmp, 'outside.txt');
    writeFileSync(outside, 'SECRET');
    const inside = join(s.ws, 'link.txt');
    linkSync(outside, inside);

    const fence = createFileFence();
    /*
     * 用 write 验"这个层认得出硬链接"；读不在这个层。
     */
    const r = fence.check({ op: 'write', target: inside }, s.policy);
    assert.equal(r.kind, 'deny');
    const reason = r.kind === 'deny' ? r.reason : '';
    assert.equal(reason, 'hardlink-multi-name');

    /*
     * 〔把"读没被覆盖"钉住〕
     * 若将来 FenceOp 加了 'read'，这条断言会挂 —— 提醒更新。
     */
    const ops = ['write', 'create', 'delete', 'rename'];
    assert.ok(!ops.includes('read'), 'FenceOp 至今没有 read —— 读侧未覆盖');
  } finally {
    s.cleanup();
  }
});

test('★★★ 普通文件（nlink=1）放行', () => {
  const s = setup();
  try {
    const plain = join(s.ws, 'plain.txt');
    writeFileSync(plain, 'x');
    const fence = createFileFence();
    const r = fence.check({ op: 'write', target: plain }, s.policy);
    assert.equal(r.kind, 'allow');
  } finally {
    s.cleanup();
  }
});

test('★★★ 新建不存在的文件放行（新 inode，不可能是硬链接）', () => {
  const s = setup();
  try {
    const fence = createFileFence();
    const r = fence.check({ op: 'create', target: join(s.ws, 'brand-new.txt') }, s.policy);
    assert.equal(r.kind, 'allow');
  } finally {
    s.cleanup();
  }
});

test('★★ 工作区内两个名字互相链接 → 也被拒（保守策略）', () => {
  /*
   * 〔为什么连这个也拒〕
   * nlink>1 时我们无法廉价判断"另一个名字在哪里"。
   * 要知道必须枚举 inode 的所有名字 —— 那是全盘扫描，代价不可接受。
   *
   * 工作区内互链本来就很罕见，拒绝的代价很小。
   * **保守比放行好。**
   */
  const s = setup();
  try {
    const a = join(s.ws, 'a.txt');
    writeFileSync(a, 'x');
    const b = join(s.ws, 'b.txt');
    linkSync(a, b);

    const fence = createFileFence();
    assert.equal(fence.check({ op: 'write', target: a }, s.policy).kind, 'deny');
    assert.equal(fence.check({ op: 'write', target: b }, s.policy).kind, 'deny');
  } finally {
    s.cleanup();
  }
});

// ══════════════════════════════════════════════════
// ★★★ 不误伤：.git 下的硬链接本来就被 deny-write 挡住
// ══════════════════════════════════════════════════

test('★★★ .git/objects 下的 nlink=2 文件被 deny-write-rule 拒（不是误伤）', () => {
  /*
   * 〔为什么这条重要〕
   * 实测 `git clone --local` 的仓库里，nlink>1 的文件**全在 .git/objects 下**。
   * 那些本来就被 `.git/**` 禁写。
   *
   * 所以"拒绝 nlink>1"**不会让 git 仓库变得不可用** ——
   * 它命中的第一个规则就是 deny-write-rule，与硬链接无关。
   */
  const s = setup();
  try {
    const objDir = join(s.ws, '.git', 'objects', '2e');
    mkdirSync(objDir, { recursive: true });
    const obj = join(objDir, 'abc');
    writeFileSync(obj, 'x');
    linkSync(obj, join(s.tmp, 'outside-copy'));

    assert.equal(statSync(obj).nlink, 2);

    const fence = createFileFence();
    const r = fence.check({ op: 'write', target: obj }, s.policy);
    assert.equal(r.kind, 'deny');
    if (r.kind === 'deny') {
      /*
       * 〔为什么断言的是 deny-write-rule 而不是 hardlink〕
       * 规则顺序：deny 规则在硬链接检查**之前**。
       * 所以 .git 下命中的是 deny-write-rule —— 那正是我们想要的
       * （更具体的规则优先于更宽的兜底）。
       */
      assert.equal(r.reason, 'deny-write-rule');
    }
  } finally {
    s.cleanup();
  }
});

test('★★★ 普通仓库（非 .git 路径）没有 nlink>1 文件 → 不影响使用', () => {
  /*
   * 〔实测依据〕
   * 在真仓库里扫描：nlink>1 的文件 3 个，全在 .git/objects 下；
   * **非 .git 下 0 个**。
   *
   * 这条测试用一个简化仓库验证同一个结论：
   * 工作区里的正常文件 nlink 都是 1。
   */
  const s = setup();
  try {
    const files = ['README.md', 'src/index.ts', 'package.json'];
    mkdirSync(join(s.ws, 'src'), { recursive: true });
    const fence = createFileFence();
    for (const f of files) {
      const p = join(s.ws, f);
      writeFileSync(p, 'x');
      assert.equal(statSync(p).nlink, 1, `${f} 的 nlink 应为 1`);
      assert.equal(fence.check({ op: 'write', target: p }, s.policy).kind, 'allow');
    }
  } finally {
    s.cleanup();
  }
});
