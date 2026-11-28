/**
 * 附件端点测试（R5）。
 *
 * 依据 `docs/render-design.md §6.4` 的四条安全边界：
 *   · 端点只返回**本会话**的附件
 *   · `Content-Disposition`（图片除外）
 *   · `X-Content-Type-Options: nosniff`
 *   · 大小上限 25MB
 *
 * §12 验收标准 11：附件端点只返回本会话的（跨会话请求返回 404）。
 *
 * ── 为什么这些测试必须存在 ────────────────────────
 *
 * 一个"按哈希读文件"的端点，如果实现成 `join(dir, sha256)`，
 * 攻击者传 `../../../../etc/passwd` 就能读到任意文件。
 * 这类漏洞**不会在正常使用中暴露**，只有恶意输入才触发 ——
 * 所以必须用负例测试钉死。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';

import {
  lookupAttachment,
  guessMime,
  inlineDisposition,
  attachmentHeaders,
  MAX_ATTACHMENT_BYTES,
} from '../src/attachment-serve.js';

/** 建一个临时 JLC home，并在会话目录放一个附件。 */
async function setup(): Promise<{ root: string; cleanup: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), 'jlc-att-'));
  const dir = join(root, 'mirror', 'c1', 'attachment');
  await mkdir(dir, { recursive: true });
  const data = 'hello attachment';
  const sha = createHash('sha256').update(data).digest('hex');
  await writeFile(join(dir, `${sha}-note.txt`), data);
  return {
    root,
    cleanup: async () => {
      await rm(root, { recursive: true, force: true });
    },
  };
}

// ══════════════════════════════════════════════════
// ★★ 路径穿越（最重要）
// ══════════════════════════════════════════════════

test('★★ 路径穿越被拒（../）', async () => {
  const { root, cleanup } = await setup();
  try {
    for (const bad of [
      '../../etc/passwd',
      '../note.txt',
      '/etc/passwd',
      'attachment/../../x',
      '..%2F..%2Fx',
    ]) {
      const r = await lookupAttachment(root, 'c1', bad);
      assert.equal(r.ok, false, `「${bad}」必须被拒`);
      assert.equal(r.ok === false ? r.reason : '', 'bad-hash');
    }
  } finally {
    await cleanup();
  }
});

test('★★ 非 64 位十六进制一律拒绝', async () => {
  const { root, cleanup } = await setup();
  try {
    for (const bad of ['', 'abc', 'z'.repeat(64), 'a'.repeat(63), 'a'.repeat(65), 'A'.repeat(64) + '!']) {
      const r = await lookupAttachment(root, 'c1', bad);
      assert.equal(r.ok, false, `「${bad}」必须被拒`);
    }
  } finally {
    await cleanup();
  }
});

test('大小写不敏感（大写十六进制可以）', async () => {
  const { root, cleanup } = await setup();
  try {
    const data = 'hello attachment';
    const sha = createHash('sha256').update(data).digest('hex');
    const r = await lookupAttachment(root, 'c1', sha.toUpperCase());
    assert.equal(r.ok, true, '大写应能查到大写规范化后的小写名');
  } finally {
    await cleanup();
  }
});

// ══════════════════════════════════════════════════
// ★★ 跨会话隔离（§12.11）
// ══════════════════════════════════════════════════

test('★★ 不能通过另一个会话 id 读到本会话附件', async () => {
  const { root, cleanup } = await setup();
  try {
    const data = 'hello attachment';
    const sha = createHash('sha256').update(data).digest('hex');
    // c1 里有，c2 里没有
    const inC1 = await lookupAttachment(root, 'c1', sha);
    assert.equal(inC1.ok, true);
    const inC2 = await lookupAttachment(root, 'c2', sha);
    assert.equal(inC2.ok, false);
    assert.equal(inC2.ok === false ? inC2.reason : '', 'not-found');
  } finally {
    await cleanup();
  }
});

test('★★ 猜别人的哈希也读不到（换会话即可证明隔离）', async () => {
  const { root, cleanup } = await setup();
  try {
    const data = 'hello attachment';
    const sha = createHash('sha256').update(data).digest('hex');
    // 即使知道正确哈希，另一个会话也读不到
    assert.equal((await lookupAttachment(root, 'c-other', sha)).ok, false);
  } finally {
    await cleanup();
  }
});

test('会话目录不存在时返回 not-found（不报错）', async () => {
  const { root, cleanup } = await setup();
  try {
    const r = await lookupAttachment(root, 'no-such-conv', 'a'.repeat(64));
    assert.equal(r.ok, false);
    assert.equal(r.ok === false ? r.reason : '', 'not-found');
  } finally {
    await cleanup();
  }
});

test('哈希合法但文件不存在 → not-found', async () => {
  const { root, cleanup } = await setup();
  try {
    const r = await lookupAttachment(root, 'c1', 'b'.repeat(64));
    assert.equal(r.ok, false);
    assert.equal(r.ok === false ? r.reason : '', 'not-found');
  } finally {
    await cleanup();
  }
});

// ══════════════════════════════════════════════════
// 正常查找
// ══════════════════════════════════════════════════

test('★ 能查到，文件名去掉哈希前缀', async () => {
  const { root, cleanup } = await setup();
  try {
    const data = 'hello attachment';
    const sha = createHash('sha256').update(data).digest('hex');
    const r = await lookupAttachment(root, 'c1', sha);
    assert.equal(r.ok, true);
    if (r.ok) {
      assert.equal(r.sha256, sha);
      assert.equal(r.name, 'note.txt', '前缀要被去掉');
      assert.equal(r.size, data.length);
    }
  } finally {
    await cleanup();
  }
});

test('★ 大小上限是 25MB（与跨机 §6.3 一致）', () => {
  assert.equal(MAX_ATTACHMENT_BYTES, 25 * 1024 * 1024);
});

// ══════════════════════════════════════════════════
// ★ MIME 判定
// ══════════════════════════════════════════════════

test('★ MIME 按扩展名判定，不信任客户端', () => {
  assert.equal(guessMime('a.png'), 'image/png');
  assert.equal(guessMime('a.JPG'), 'image/jpeg');
  assert.equal(guessMime('a.md'), 'text/plain; charset=utf-8');
  assert.equal(guessMime('a.json'), 'application/json; charset=utf-8');
  assert.equal(guessMime('a.mp3'), 'audio/mpeg');
  assert.equal(guessMime('a.mp4'), 'video/mp4');
});

test('★ 认不出的扩展名 → octet-stream（不是猜）', () => {
  assert.equal(guessMime('a.exe'), 'application/octet-stream');
  assert.equal(guessMime('a'), 'application/octet-stream');
  assert.equal(guessMime('a.html'), 'application/octet-stream');
});

// ══════════════════════════════════════════════════
// ★★ Content-Disposition（防 HTML 执行）
// ══════════════════════════════════════════════════

test('★★ 图片/音视频内联，其余强制下载', () => {
  assert.equal(inlineDisposition('image/png'), true);
  assert.equal(inlineDisposition('audio/mpeg'), true);
  assert.equal(inlineDisposition('video/mp4'), true);
  assert.equal(inlineDisposition('application/pdf'), false);
  assert.equal(inlineDisposition('text/plain; charset=utf-8'), false);
  assert.equal(inlineDisposition('application/octet-stream'), false);
});

test('★★ SVG 不内联（SVG 可内嵌 script，等于可执行页面）', () => {
  assert.equal(inlineDisposition('image/svg+xml'), false);
});

test('★★ 响应头四条安全边界都在', () => {
  const h = attachmentHeaders('image/png', 'a.png', 123);
  assert.equal(h['X-Content-Type-Options'], 'nosniff');
  assert.match(h['Content-Disposition'] ?? '', /^inline; filename="a\.png"$/);
  assert.equal(h['Content-Type'], 'image/png');
  assert.equal(h['Content-Length'], '123');
});

test('★★ 非图片用 attachment 而不是 inline', () => {
  const h = attachmentHeaders('text/plain; charset=utf-8', 'a.txt', 10);
  assert.match(h['Content-Disposition'] ?? '', /^attachment;/);
});

test('★ 文件名里的引号与换行被替换（防头注入）', () => {
  const h = attachmentHeaders('application/octet-stream', 'a"\r\nX-Evil: 1.txt', 1);
  const cd = h['Content-Disposition'] ?? '';
  assert.ok(!cd.includes('\r'), '不能有回车');
  assert.ok(!cd.includes('\n'), '不能有换行');
  // 引号被替换，不会提前闭合 filename="..."
  assert.equal((cd.match(/"/g) ?? []).length, 2);
});

test('★ 内容寻址 → 强缓存', () => {
  const h = attachmentHeaders('image/png', 'a.png', 1);
  assert.match(h['Cache-Control'] ?? '', /immutable/);
});
