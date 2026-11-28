/**
 * 图片策略测试（R6）。
 *
 * 依据 `docs/render-design.md §6.3`：
 *   · 本地附件 / 站内路径 → 自动加载
 *   · **外部 URL → 不自动加载**（隐私边界）
 *   · `data:` 只允许图片 MIME
 *   · `http:` 允许但标注非加密
 *   · alt 缺失用 URL 末段
 *   · GIF 不自动播放
 *   · 超过 400px 高折叠
 *
 * ── 为什么负例比正例更重要 ────────────────────────
 *
 * 这条规则判断错了，界面**看起来完全正常**，只是悄悄向第三方发了请求。
 * 不会崩溃、不会报错、不会有人发现 —— 只有日志里多一条外连。
 *
 * 所以每一个"不该自动加载"的形态都必须有断言。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  classifyImage,
  shouldAutoLoad,
  imageLabel,
  describeLoadError,
  shouldCollapse,
  isAnimated,
  IMAGE_COLLAPSE_HEIGHT,
} from '../src/image-policy.js';

// ══════════════════════════════════════════════════
// ★★ 隐私边界：外部图片一律不自动加载
// ══════════════════════════════════════════════════

test('★★ 外部 https 图片不自动加载', () => {
  const s = classifyImage('https://evil.com/a.png');
  assert.equal(s.kind, 'external');
  assert.equal(shouldAutoLoad(s), false, '外部图片不能自动加载');
});

test('★★ 外部 http 图片也不自动加载', () => {
  const s = classifyImage('http://intranet/a.png');
  assert.equal(s.kind, 'external');
  assert.equal(shouldAutoLoad(s), false);
});

test('★★ 各种外部形态都不自动加载（穷举）', () => {
  const external = [
    'https://a.com/x.png',
    'http://a.com/x.png',
    'HTTPS://A.COM/X.PNG',
    'https://a.com/x.png?a=1',
    'https://user:pass@a.com/x.png',
    'https://a.com:8080/x.png',
    'https://a.com/deep/path/x.png',
    'https://xn--fiqs8s.com/x.png',
  ];
  for (const url of external) {
    const s = classifyImage(url);
    assert.equal(s.kind, 'external', `${url} 应判为 external`);
    assert.equal(shouldAutoLoad(s), false, `${url} 不能自动加载`);
  }
});

// ══════════════════════════════════════════════════
// 自动加载的三种（内容已在本机 / 同源）
// ══════════════════════════════════════════════════

test('★ 站内相对路径自动加载', () => {
  for (const p of ['/assets/a.png', './a.png', '../a.png', 'images/a.png']) {
    const s = classifyImage(p);
    assert.equal(s.kind, 'same-origin', `${p} 应判为 same-origin`);
    assert.equal(shouldAutoLoad(s), true, `${p} 应自动加载`);
  }
});

test('★ data: 图片自动加载', () => {
  const s = classifyImage('data:image/png;base64,iVBORw0KGgo=');
  assert.equal(s.kind, 'data');
  assert.equal(shouldAutoLoad(s), true);
});

// ══════════════════════════════════════════════════
// ★★ data: 只允许图片 MIME
// ══════════════════════════════════════════════════

test('★★ data:text/html 被拒', () => {
  const s = classifyImage('data:text/html;base64,PHNjcmlwdD4=');
  assert.equal(s.kind, 'rejected');
  assert.equal(s.kind === 'rejected' ? s.reason : '', 'bad-data');
  assert.equal(shouldAutoLoad(s), false);
});

test('★★ data:svg 被拒（SVG 可内嵌 script）', () => {
  const s = classifyImage('data:image/svg+xml;base64,PHN2Zz4=');
  assert.equal(s.kind, 'rejected');
  assert.equal(shouldAutoLoad(s), false);
});

test('★ 允许的图片 MIME 都能过', () => {
  for (const mime of ['png', 'jpeg', 'jpg', 'gif', 'webp']) {
    const s = classifyImage(`data:image/${mime};base64,AAAA`);
    assert.equal(s.kind, 'data', `data:image/${mime} 应允许`);
  }
});

test('★ 非 base64 的 data 图片被拒', () => {
  // 只允许 base64 形式，避免 urlencoded 里的怪内容
  assert.equal(classifyImage('data:image/png,raw').kind, 'rejected');
});

// ══════════════════════════════════════════════════
// ★★ 危险协议被拒
// ══════════════════════════════════════════════════

test('★★ javascript: 被拒', () => {
  const s = classifyImage('javascript:alert(1)');
  assert.equal(s.kind, 'rejected');
  assert.equal(s.kind === 'rejected' ? s.reason : '', 'scheme');
});

test('★★ vbscript: / file: 被拒', () => {
  assert.equal(classifyImage('vbscript:x').kind, 'rejected');
  assert.equal(classifyImage('file:///etc/passwd').kind, 'rejected');
});

test('★★ 未知协议被拒（不猜）', () => {
  for (const s of ['ftp://a.com/x.png', 'chrome://x', 'about:blank', 'blob:x']) {
    assert.equal(classifyImage(s).kind, 'rejected', `${s} 应被拒`);
  }
});

test('空 src 被拒', () => {
  const s = classifyImage('');
  assert.equal(s.kind, 'rejected');
  assert.equal(s.kind === 'rejected' ? s.reason : '', 'empty');
  assert.equal(shouldAutoLoad(s), false);
});

// ══════════════════════════════════════════════════
// http 标注非加密
// ══════════════════════════════════════════════════

test('★ https 标为加密，http 标为非加密', () => {
  const h = classifyImage('https://a.com/x.png');
  assert.equal(h.kind === 'external' ? h.https : null, true);
  const p = classifyImage('http://a.com/x.png');
  assert.equal(p.kind === 'external' ? p.https : null, false);
});

test('★ 主机名被解析出来（占位卡要显示域名）', () => {
  const s = classifyImage('https://tracker.example.com/x.png');
  assert.equal(s.kind === 'external' ? s.host : '', 'tracker.example.com');
});

// ══════════════════════════════════════════════════
// alt 缺失用 URL 末段
// ══════════════════════════════════════════════════

test('★ alt 优先', () => {
  const s = classifyImage('https://a.com/x.png');
  assert.equal(imageLabel('说明文字', s), '说明文字');
});

test('★ alt 缺失 → URL 末段', () => {
  const s = classifyImage('https://a.com/path/pic.png');
  assert.equal(imageLabel('', s), 'pic.png');
});

test('★ alt 缺失且带 query → 去掉 query', () => {
  const s = classifyImage('https://a.com/pic.png?v=2');
  assert.equal(imageLabel('', s), 'pic.png');
});

test('★ alt 只有空白也当作缺失', () => {
  const s = classifyImage('https://a.com/pic.png');
  assert.equal(imageLabel('   ', s), 'pic.png');
});

test('附件 alt 缺失用哈希前缀', () => {
  const s = classifyImage('a'.repeat(64));
  assert.equal(imageLabel('', s), '附件 aaaaaaaa');
});

// ══════════════════════════════════════════════════
// 折叠与动图
// ══════════════════════════════════════════════════

test('★ 超过 400px 高折叠', () => {
  assert.equal(IMAGE_COLLAPSE_HEIGHT, 400);
  assert.equal(shouldCollapse(401), true);
  assert.equal(shouldCollapse(400), false);
  assert.equal(shouldCollapse(200), false);
});

test('★ GIF / WebP 判为动图（不自动播放）', () => {
  assert.equal(isAnimated('https://a.com/x.gif'), true);
  assert.equal(isAnimated('https://a.com/x.webp'), true);
  assert.equal(isAnimated('https://a.com/x.gif?f=1'), true);
  assert.equal(isAnimated('https://a.com/x.png'), false);
});

// ══════════════════════════════════════════════════
// 失败原因
// ══════════════════════════════════════════════════

test('★ 每种失败原因都有中文说明', () => {
  for (const e of ['http-error', 'network', 'cors', 'too-large', 'unknown'] as const) {
    const s = describeLoadError(e);
    assert.ok(s.length > 0, `${e} 没有说明`);
    assert.notEqual(s, e, `${e} 不该原样返回英文`);
  }
});

// ══════════════════════════════════════════════════
// 附件形态（占位：R5 的 sha256）
// ══════════════════════════════════════════════════

test('★★ 裸 sha256 判为附件（不只是"相对路径"）', () => {
  /*
   * 〔为什么这条重要〕64 位哈希没有扩展名、没有斜杠。
   * 如果按"无协议 = 相对路径"处理，它会被当成同源路径去请求 → 404，
   * 而它其实是**本会话附件**，应该走 `?conversationId=` 那个端点。
   *
   * 第一版漏了这个分支，断言 `imageLabel` 返回"附件 …"时挂掉才发现。
   */
  const s = classifyImage('a'.repeat(64));
  assert.equal(s.kind, 'attachment');
  assert.equal(s.kind === 'attachment' ? s.sha256 : '', 'a'.repeat(64));
  // 内容已在本机 → 自动加载
  assert.equal(shouldAutoLoad(s), true);
});

test('大写哈希也认作附件', () => {
  assert.equal(classifyImage('A'.repeat(64)).kind, 'attachment');
});

test('★ 永不抛错（最坏输入）', () => {
  const worst = [
    '',
    ' ',
    '://',
    'https://',
    'https://a b c/x.png',
    '\u0000',
    'data:',
    'data:image/',
    '#',
    '/',
    '.',
    '..',
    'a'.repeat(5000),
  ];
  for (const w of worst) {
    assert.doesNotThrow(() => classifyImage(w), `输入 ${JSON.stringify(w.slice(0, 20))}`);
  }
});
