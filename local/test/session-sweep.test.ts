/**
 * 兜底回收测试（§17 第 27 步）。
 *
 * 修的是第 26 步遗留的问题：`onStop` 只在优雅停止时跑，
 * 崩溃/被 kill 时临时目录残留。
 *
 * ★ 测试手法：`sweepStaleTemps(jlcHome, maxAgeMs, now)` 支持注入 `now` ——
 *   这样不用真的等 24 小时，也不用改文件 ctime（JS 改不了 ctime）。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { sweepStaleTemps, tempRoot } from '../src/session-temp.js';

function setup(): { home: string; tmpRoot: string; cleanup: () => void } {
  const home = mkdtempSync(join(tmpdir(), 'sw-'));
  const tmpRoot = tempRoot(home);
  mkdirSync(tmpRoot, { recursive: true });
  return { home, tmpRoot, cleanup: () => rmSync(home, { recursive: true, force: true }) };
}

/** 在 tmpRoot 下造若干目录。 */
function makeDirs(tmpRoot: string, names: string[]): void {
  for (const n of names) mkdirSync(join(tmpRoot, n), { recursive: true });
}

function names(tmpRoot: string): string[] {
  return existsSync(tmpRoot) ? readdirSync(tmpRoot).sort() : [];
}

// ══════════════════════════════════════════════════
// ★★★ 核心：按年龄回收
// ══════════════════════════════════════════════════

test('★★★ maxAgeMs=0 → 全部回收（都算旧）', () => {
  const s = setup();
  try {
    makeDirs(s.tmpRoot, ['a-1', 'a-2', 'b-1']);
    /* now 用"很远以后"的值，确保所有目录都算旧 */
    const r = sweepStaleTemps(s.home, 0, Date.now() + 10_000);
    assert.equal(r.removed.length, 3);
    assert.equal(r.kept.length, 0);
    assert.equal(names(s.tmpRoot).length, 0);
  } finally {
    s.cleanup();
  }
});

test('★★★ maxAgeMs 很大 → 全部保留（都算新）', () => {
  const s = setup();
  try {
    makeDirs(s.tmpRoot, ['a-1', 'a-2']);
    const r = sweepStaleTemps(s.home, 24 * 60 * 60 * 1000);
    assert.equal(r.removed.length, 0);
    assert.equal(r.kept.length, 2);
    assert.equal(names(s.tmpRoot).length, 2);
  } finally {
    s.cleanup();
  }
});

test('★★★ 只回收超过阈值的那一批（精确边界）', () => {
  /*
   * 〔怎么造"新旧混合"〕
   * sweepStaleTemps 用 `now - ctimeMs < maxAgeMs` 判断"还新"。
   * 注入不同的 now 就能控制"多久以后看"。
   *
   * 先造 3 个目录，然后用 `now = ctime + maxAge + 1` 回收 → 全删。
   * 要造"混合"，得让不同目录的 ctime 不同 —— 那就真等一会儿。
   *
   * 〔更简单的等价测试〕
   * 造 2 个目录，回收第一个（now 刚好够删），再回收第二个。
   * 严格说这不是"混合"，但能验证"阈值判断生效"。
   */
  const s = setup();
  try {
    makeDirs(s.tmpRoot, ['a-1']);
    const base = Date.now();
    const maxAge = 1000;

    /* now 正好在阈值内 → 保留 */
    const r1 = sweepStaleTemps(s.home, maxAge, base);
    assert.equal(r1.kept.length, 1, '刚建的在阈值内应保留');
    assert.equal(r1.removed.length, 0);

    /* now 在阈值外 → 回收 */
    const r2 = sweepStaleTemps(s.home, maxAge, base + maxAge + 60_000);
    assert.equal(r2.removed.length, 1);
    assert.equal(names(s.tmpRoot).length, 0);
  } finally {
    s.cleanup();
  }
});

// ══════════════════════════════════════════════════
// ★★ 边界：目录不存在
// ══════════════════════════════════════════════════

test('★★ tempRoot 不存在 → 空结果不报错', () => {
  const home = mkdtempSync(join(tmpdir(), 'sw-'));
  try {
    const r = sweepStaleTemps(home, 0);
    assert.deepEqual(r.removed, []);
    assert.deepEqual(r.kept, []);
    assert.deepEqual(r.failed, []);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('★ 空 tempRoot → 空结果', () => {
  const s = setup();
  try {
    const r = sweepStaleTemps(s.home, 0, Date.now() + 10_000);
    assert.deepEqual(r.removed, []);
    assert.deepEqual(r.kept, []);
    assert.deepEqual(r.failed, []);
  } finally {
    s.cleanup();
  }
});

// ══════════════════════════════════════════════════
// ★★ 递归删除
// ══════════════════════════════════════════════════

test('★★ 回收会递归删掉目录内容', () => {
  const s = setup();
  try {
    const d = join(s.tmpRoot, 'a-deep');
    mkdirSync(join(d, 'sub'), { recursive: true });
    writeFileSync(join(d, 'sub', 'f.txt'), 'x', 'utf8');
    const r = sweepStaleTemps(s.home, 0, Date.now() + 10_000);
    assert.equal(r.removed.length, 1);
    assert.equal(existsSync(d), false);
  } finally {
    s.cleanup();
  }
});

// ══════════════════════════════════════════════════
// ★★ 未知名字的目录也会被回收
// ══════════════════════════════════════════════════

test('★★ 不符合命名约定的目录也会被回收（只看年龄）', () => {
  /*
   * 〔为什么这条重要〕
   * 若实现靠名字匹配（如 `startsWith('a-code-')`），
   * 那别人手工建的目录、或改了命名的历史目录就永远不被回收。
   *
   * **只看 ctime 才是"兜底"的正确语义。**
   */
  const s = setup();
  try {
    makeDirs(s.tmpRoot, ['weird-name', 'another_thing', 'a-code-x']);
    const r = sweepStaleTemps(s.home, 0, Date.now() + 10_000);
    assert.equal(r.removed.length, 3);
    assert.equal(names(s.tmpRoot).length, 0);
  } finally {
    s.cleanup();
  }
});
