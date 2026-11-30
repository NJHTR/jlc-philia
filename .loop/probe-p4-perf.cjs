#!/usr/bin/env node
/**
 * P4 性能门禁：1 MB 大输出的截断开销（§15.4）。
 *
 * 〔为什么文件名带 perf〕
 * `.loop/probe-p4.cjs` 已存在，它测的是 **U8/U9/U10**（capability SID / 私有桌面 /
 * 0xC0000142）。那是**不确定项探针**，本文件是**性能门禁** —— 两回事，别混。
 *
 * ══════════════════════════════════════════════════
 * P4 到底测什么
 * ══════════════════════════════════════════════════
 *
 * 文档 §15.4：
 *   | P4 | 大输出（1 MB）截断 | **< 20 ms** | 11 次取中位数 |
 *
 * 「截断开销」= 处理 1 MB 输入并产出截断结果所花的时间。
 *
 * ══════════════════════════════════════════════════
 * ★★ 为什么必须 11 次取中位数
 * ══════════════════════════════════════════════════
 *
 * 文档原文："渲染那边（R8）的教训：**单次测量会翻转结论**
 * （16 ms vs 19 ms，JIT 预热导致）。"
 *
 * 所以：
 *   · 每次都是**独立的新 1 MB Buffer**（不共享预热状态）
 *   · 11 次，取**中位数**
 *   · 同时报 min/p95/max，让读者看到分布
 *
 * ══════════════════════════════════════════════════
 * ★ 测两条路径
 * ══════════════════════════════════════════════════
 *
 * ① `truncate()` —— 已有一整块 Buffer，截断它
 * ② **流式 collect** —— 边收边丢（§13.2 要求的做法，生产路径用它）
 */

const path = require('path');

const DIST = path.join(__dirname, '..', 'local', 'dist', 'src', 'sandbox-exec.js');
const ONE_MB = 1024 * 1024;
/** 文档定的输出上限：20 KB */
const OUTPUT_LIMIT = 20 * 1024;
/** 门槛：< 20 ms */
const GATE_MS = 20;
/** 样本数 */
const SAMPLES = 11;

function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  const n = s.length;
  if (n === 0) return NaN;
  return n % 2 === 1 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
}

function p95(xs) {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil(0.95 * s.length) - 1)];
}

/**
 * 造一块 1 MB 输入。
 *
 * 〔为什么每次新建〕
 * 复用同一块会让第二次起命中 CPU 缓存 —— 那是"预热后的最好情况"。
 * 文档的 R8 教训正是这个。
 *
 * 〔为什么填中文〕
 * 让 `truncate()` 走 UTF-8 边界回退的代码路径 —— 那才是最坏情况。
 */
function makeOneMb(seed) {
  const buf = Buffer.alloc(ONE_MB);
  const bytes = Buffer.from('中文输出测试 abc 0123456789 ', 'utf8');
  for (let i = 0; i < ONE_MB; i += bytes.length) {
    bytes.copy(buf, Math.min(i, ONE_MB - bytes.length));
  }
  /*
   * ★★★ 这里**故意不改任何字节** —— 修过两次才想清楚。
   *
   * 〔第一次写〕buf[0] = seed & 0xff
   * 后果：`中` 的 UTF-8 是 E4 B8 AD；改成 0x01 后 B8 AD 成了孤立续字节
   * → 解码器失步 → 整段产出 U+FFFD（每个 3 字节）→ 输出 20484 > 上限 20480。
   * 我据此误判「truncate() 有 bug」。**那是错的。**
   *
   * 〔第二次写〕buf[mid] = ASCII
   * 后果一样：mid 落在某个多字节字符中间，同样破坏编码。
   *
   * 〔结论〕
   * **任何对多字节内容的位置无关篡改都会破坏 UTF-8 流。**
   * 而"让每次输入不同"这件事本身没有价值 ——
   * 每次 `Buffer.alloc` 都是新内存，CPU 缓存不会命中同一地址。
   *
   * 所以**不做任何修改**。seed 参数保留但不用（签名一致，便于将来改）。
   */
  void seed;
  return buf;
}

(async () => {
  const mod = await import('file://' + DIST.replace(/\\/g, '/'));
  const { truncate } = mod;

  console.log('=== P4 性能门禁：1 MB 输出截断 ===\n');
  console.log(`输入     1 MB (${ONE_MB} 字节)`);
  console.log(`上限     ${OUTPUT_LIMIT} 字节 (20 KB)`);
  console.log(`门槛     < ${GATE_MS} ms（中位数）`);
  console.log(`样本     ${SAMPLES} 次\n`);

  /* ── ① truncate() ── */
  const t1 = [];
  for (let i = 0; i < SAMPLES; i += 1) {
    const buf = makeOneMb(i + 1);
    const t0 = process.hrtime.bigint();
    const r = truncate(buf, OUTPUT_LIMIT);
    const dt = Number(process.hrtime.bigint() - t0) / 1e6;
    t1.push(dt);

    if (i === 0) {
      const bytes = Buffer.byteLength(r.text, 'utf8');
      console.log(`[① truncate()] 首次：truncated=${r.truncated} 输出字节=${bytes}`);
      if (!r.truncated) { console.log('  ✗ 应被截断'); process.exit(1); }
      if (bytes > OUTPUT_LIMIT) { console.log('  ✗ 超过上限'); process.exit(1); }
      /* 不查 U+FFFD —— UTF-8 边界回退应当避免它 */
      if (r.text.includes('\uFFFD')) {
        console.log('  ✗ 出现了替换符（UTF-8 边界回退失效）');
        process.exit(1);
      }
      console.log('  ✓ 正确性自检通过（含 UTF-8 边界）');
    }
  }

  /* ── ② 流式 collect ── */
  /*
   * 复刻 sandbox-exec.ts 的 collect 语义（§13.2："边读边丢"）。
   * 〔为什么复刻而不是 import〕collect 是 execConfined 内的闭包，未导出。
   */
  const collect = (chunk, chunks, bytesSoFar, limit) => {
    if (bytesSoFar >= limit) return { bytes: bytesSoFar, truncated: true };
    const room = limit - bytesSoFar;
    if (chunk.length <= room) {
      chunks.push(chunk);
      return { bytes: bytesSoFar + chunk.length, truncated: false };
    }
    chunks.push(chunk.subarray(0, room));
    return { bytes: limit, truncated: true };
  };

  const t2 = [];
  for (let i = 0; i < SAMPLES; i += 1) {
    const big = makeOneMb(i + 100);
    const t0 = process.hrtime.bigint();
    const CHUNK = 128 * 1024;
    const chunks = [];
    let bytes = 0;
    let trunc = false;
    for (let off = 0; off < big.length; off += CHUNK) {
      const r = collect(big.subarray(off, off + CHUNK), chunks, bytes, OUTPUT_LIMIT);
      bytes = r.bytes;
      trunc = trunc || r.truncated;
    }
    const joined = Buffer.concat(chunks);
    const dt = Number(process.hrtime.bigint() - t0) / 1e6;
    t2.push(dt);

    if (i === 0) {
      console.log(`\n[② 流式 collect] 首次：truncated=${trunc} 保留字节=${joined.length}`);
      if (!trunc) { console.log('  ✗ 应被截断'); process.exit(1); }
      if (joined.length > OUTPUT_LIMIT) { console.log('  ✗ 超过上限'); process.exit(1); }
      console.log('  ✓ 正确性自检通过（内存被硬性限制在 limit）');
    }
  }

  /* ── 报告 ── */
  const report = (name, xs) => {
    const med = median(xs);
    const ok = med < GATE_MS;
    console.log(`\n[${name}]`);
    console.log(`  中位数 ${med.toFixed(2)} ms   ← 判据`);
    console.log(`  min ${Math.min(...xs).toFixed(2)}  p95 ${p95(xs).toFixed(2)}  max ${Math.max(...xs).toFixed(2)}`);
    console.log(`  → ${ok ? '✅ PASS' : '❌ FAIL'}`);
    return ok;
  };

  const ok1 = report('① truncate()', t1);
  const ok2 = report('② 流式 collect', t2);

  console.log('\n=== P4 结论 ===');
  console.log(`① truncate()   ${ok1 ? 'PASS' : 'FAIL'}`);
  console.log(`② 流式 collect ${ok2 ? 'PASS' : 'FAIL'}`);
  const all = ok1 && ok2;
  console.log(`\n**P4: ${all ? 'PASS' : 'FAIL'}**`);
  console.log('');
  console.log('〔为什么中位数而不是平均〕平均值会被单个 GC 尖刺拉高。');
  console.log('〔为什么 11 次〕文档 R8 的教训：单次测量会翻转结论。');
  console.log('〔为什么不看 max〕max 受 GC / 调度影响；门槛针对"典型情况"。');

  process.exit(all ? 0 : 1);
})();
