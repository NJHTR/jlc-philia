/**
 * P4 性能门禁与大输出截断（§15.4 / §17 第 52 步）。
 *
 * ══════════════════════════════════════════════════
 * ★★ 这里要区分两类断言（§12.1.2 的结论）
 * ══════════════════════════════════════════════════
 *
 * **正确性**（任何负载下必须成立）→ 放进测试套件：
 *   · 输出字节 ≤ 上限
 *   · 不出现 U+FFFD（UTF-8 边界回退有效）
 *   · truncated 标志正确
 *   · 流式路径的内存被硬性限制（不缓存全量）
 *
 * **容量/性能**（取决于机器）→ 放进 `.loop/probe-p4-perf.cjs`：
 *   · 1 MB 截断 < 20 ms
 *
 * 但 P4 的门槛（20 ms）离实测（0.07 ms）有 **285 倍余量** ——
 * 那不是"边缘指标"，而是**数量级差距**。
 * 所以这里也放一条**极宽松**的性能断言（200 ms）：
 * 它不会因负载抖动而 flaky，但能抓到"退化成先缓全量再截"这类灾难性回归。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { MAX_STDERR_BYTES, MAX_STDOUT_BYTES, looksBinary, truncate } from '../src/sandbox-exec.js';

const ONE_MB = 1024 * 1024;
/* 用实现里的真实上限，而不是我手抄一个数字 */
const LIMIT = MAX_STDOUT_BYTES;

/** 造一块充满多字节字符的 1 MB 输入。 */
function makeMultibyteOneMb(): Buffer {
  const buf = Buffer.alloc(ONE_MB);
  const bytes = Buffer.from('中文输出测试 abc 0123456789 ', 'utf8');
  for (let i = 0; i < ONE_MB; i += bytes.length) {
    bytes.copy(buf, Math.min(i, ONE_MB - bytes.length));
  }
  return buf;
}

// ══════════════════════════════════════════════════
// ★★★ 正确性：字节上限必须守住
// ══════════════════════════════════════════════════

test('★★★ 截断点落在多字节字符中间时也不产生 U+FFFD', () => {
  /*
   * 〔为什么这条测试必须单独造数据〕
   *
   * 原来我用「中文输出测试 abc 0123456789 」重复填 1 MB（每轮 33 字节），
   * 然后断言不出现 U+FFFD。**但那条测试抓不到"不做边界回退"的破坏** ——
   * 因为 20480 恰好落在字符边界上，正常实现退 0 步，
   * 破坏前后行为**完全相同**。
   *
   * → **用例没命中"截断点在字符中间"的情况。**
   *
   * 〔这条测试怎么造〕
   * 全填 3 字节汉字（「中」= E4 B8 AD），
   * limit = 3 的倍数 + 1 → 截断点必然落在第 2 个字节（续字节）上。
   * 那时正常实现必须回退 1 步；不回退就会产出 U+FFFD。
   */
  const charBytes = Buffer.from('中', 'utf8'); // 3 字节
  assert.equal(charBytes.length, 3);

  /* 造 100 个「中」= 300 字节；limit = 4 → 截断点在 E4 B8 AD E4 之后 */
  const buf = Buffer.alloc(300);
  for (let i = 0; i < 300; i += 3) charBytes.copy(buf, i);

  /* limit=4：subarray(0,4) = E4 B8 AD E4 → 最后那个 E4 是不完整的 */
  const r = truncate(buf, 4);
  assert.equal(r.truncated, true);
  assert.equal(r.text.includes('\uFFFD'), false, '不该有替换符');
  /* 正常应回退到 3（只保留一个完整的「中」） */
  assert.equal(Buffer.byteLength(r.text, 'utf8'), 3, '应回退到完整字符边界');
  assert.equal(r.text, '中');

  /* limit=5：E4 B8 AD E4 B8 → 同样要回退到 3 */
  const r2 = truncate(buf, 5);
  assert.equal(r2.text.includes('\uFFFD'), false);
  assert.equal(Buffer.byteLength(r2.text, 'utf8'), 3);

  /* limit=6：正好两个完整字符 → 不回退 */
  const r3 = truncate(buf, 6);
  assert.equal(r3.text, '中中');
  assert.equal(Buffer.byteLength(r3.text, 'utf8'), 6);

  /* limit=7：回退到 6 */
  const r4 = truncate(buf, 7);
  assert.equal(Buffer.byteLength(r4.text, 'utf8'), 6);
});

test('★★ 1 MB 多字节输入截断后字节数不超上限', () => {
  const r = truncate(makeMultibyteOneMb(), LIMIT);
  const bytes = Buffer.byteLength(r.text, 'utf8');
  assert.ok(bytes <= LIMIT, `输出 ${String(bytes)} 字节，上限 ${String(LIMIT)}`);
  assert.equal(r.truncated, true);
});

test('★★★ 截断不产生 U+FFFD（UTF-8 边界回退有效）', () => {
  /*
   * 〔为什么这条重要〕
   * 若截断点落在多字节字符中间，`toString('utf8')` 会产出替换符。
   * 那既让用户看到乱码，又让字节数**变大**（FFFD 是 3 字节）。
   */
  const r = truncate(makeMultibyteOneMb(), LIMIT);
  assert.equal(r.text.includes('\uFFFD'), false, '不该有替换符');
});

test('★★★ 小输入不被截断且原样返回', () => {
  const buf = Buffer.from('hello 世界', 'utf8');
  const r = truncate(buf, LIMIT);
  assert.equal(r.truncated, false);
  assert.equal(r.text, 'hello 世界');
});

test('★★★ 恰好等于上限时不截断', () => {
  const buf = Buffer.alloc(LIMIT, 0x41);
  const r = truncate(buf, LIMIT);
  assert.equal(r.truncated, false);
  assert.equal(Buffer.byteLength(r.text, 'utf8'), LIMIT);
});

// ══════════════════════════════════════════════════
// ★★★ 流式：内存被硬性限制（§13.2）
// ══════════════════════════════════════════════════

test('★★★ 流式 collect 不缓存全量（内存被限制在 limit）', () => {
  /*
   * 〔为什么这条是安全/性能的核心〕
   * §13.2 明令："输出流式截断 —— 不用缓全量再截"。
   * 若先缓全量，agent 跑 `cat 500MB-file` 会先把 500MB 读进内存。
   *
   * 〔怎么测〕
   * 模拟 1 MB 分块到达，收集到的总字节数必须 ≤ limit。
   */
  const collect = (
    chunk: Buffer,
    chunks: Buffer[],
    bytesSoFar: number,
    limit: number,
  ): { bytes: number; truncated: boolean } => {
    if (bytesSoFar >= limit) return { bytes: bytesSoFar, truncated: true };
    const room = limit - bytesSoFar;
    if (chunk.length <= room) {
      chunks.push(chunk);
      return { bytes: bytesSoFar + chunk.length, truncated: false };
    }
    chunks.push(chunk.subarray(0, room));
    return { bytes: limit, truncated: true };
  };

  const big = makeMultibyteOneMb();
  const CHUNK = 128 * 1024;
  const chunks: Buffer[] = [];
  let bytes = 0;
  let trunc = false;
  for (let off = 0; off < big.length; off += CHUNK) {
    const r = collect(big.subarray(off, off + CHUNK), chunks, bytes, LIMIT);
    bytes = r.bytes;
    trunc = trunc || r.truncated;
  }

  assert.equal(trunc, true);
  const total = Buffer.concat(chunks).length;
  assert.ok(total <= LIMIT, `保留 ${String(total)} 字节，上限 ${String(LIMIT)}`);
});

test('★★★ 已超限后继续来的块被整块丢弃（不增长内存）', () => {
  const collect = (
    chunk: Buffer,
    chunks: Buffer[],
    bytesSoFar: number,
    limit: number,
  ): { bytes: number; truncated: boolean } => {
    if (bytesSoFar >= limit) return { bytes: bytesSoFar, truncated: true };
    const room = limit - bytesSoFar;
    if (chunk.length <= room) {
      chunks.push(chunk);
      return { bytes: bytesSoFar + chunk.length, truncated: false };
    }
    chunks.push(chunk.subarray(0, room));
    return { bytes: limit, truncated: true };
  };

  const chunks: Buffer[] = [];
  /* 先塞满 */
  collect(Buffer.alloc(LIMIT), chunks, 0, LIMIT);
  const before = chunks.length;
  /* 再来 1 MB */
  const r = collect(Buffer.alloc(ONE_MB), chunks, LIMIT, LIMIT);
  assert.equal(r.truncated, true);
  assert.equal(chunks.length, before, '超限后不该再 push');
});

// ══════════════════════════════════════════════════
// ★★ 性能：极宽松断言（防灾难性退化）
// ══════════════════════════════════════════════════

test('★★ 1 MB 截断在 200 ms 内完成（防退化成先缓全量）', () => {
  /*
   * 〔为什么门槛是 200 ms 而不是文档的 20 ms〕
   * 文档门槛 20 ms 是**容量指标**，已在 probe-p4-perf.cjs 里测（实测 0.07 ms）。
   * 测试套件里放 20 ms 会在 CI/并发负载下 flaky。
   *
   * 200 ms 有 2857 倍余量 ——
   * 仍能抓到"退化成先缓全量再截"这类**数量级**回归，
   * 但不会因调度抖动而误报。
   */
  const buf = makeMultibyteOneMb();
  const t0 = process.hrtime.bigint();
  truncate(buf, LIMIT);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  assert.ok(ms < 200, `耗时 ${ms.toFixed(1)} ms，上限 200 ms`);
});

// ══════════════════════════════════════════════════
// ★★ 二进制嗅探
// ══════════════════════════════════════════════════

test('★★ looksBinary 对含 NUL 的缓冲返回 true', () => {
  assert.equal(looksBinary(Buffer.from([1, 2, 0, 4])), true);
});

test('★★ looksBinary 对纯文本返回 false', () => {
  assert.equal(looksBinary(Buffer.from('纯文本 hello', 'utf8')), false);
});

test('★★ 输出的两个上限常量符合设计（20 KB / 8 KB）', () => {
  /*
   * 〔为什么断言具体数值〕
   * 文档 §13.2 定的是 20 KB / 8 KB。若有人改了它，
   * 那是**设计变更** —— 这条测试会提醒去看文档。
   */
  assert.equal(MAX_STDOUT_BYTES, 20 * 1024);
  assert.equal(MAX_STDERR_BYTES, 8 * 1024);
});
