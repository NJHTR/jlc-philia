/**
 * fsx 的并发回归测试。
 *
 * 这个文件存在的理由：`writeFileAtomic` 号称"原子写"，但原先的临时文件名是
 * `${pid}-${Date.now()}` —— 同一进程同一毫秒内并发写同一路径时，多个写者会生成
 * **相同**的临时文件名，互相覆盖，先 rename 的一方把文件移走后后一方拿到 ENOENT。
 *
 * 实测（修复前）：50 个并发写有 41~42 个失败。
 * 修复后：200 个并发写 0 失败、0 临时文件残留。
 *
 * 没有这条测试，这个 bug 会一直存在——原有 56 个测试全过也没抓到它。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { writeFileAtomic } from '../src/fsx.js';

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'jlc-fsx-race-'));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('并发写同一路径 200 次：全部成功，无临时文件残留', async () => {
  await withTempDir(async (dir) => {
    const target = join(dir, 'race.txt');
    const N = 200;

    const results = await Promise.allSettled(
      Array.from({ length: N }, (_, i) => writeFileAtomic(target, `v${i}`)),
    );

    const rejected = results.filter((r) => r.status === 'rejected');
    assert.equal(
      rejected.length,
      0,
      `应全部成功，实际 ${rejected.length} 个失败；首个原因: ${
        rejected[0]?.status === 'rejected' ? String(rejected[0].reason) : '无'
      }`,
    );

    const leftovers = (await readdir(dir)).filter((name) => name.includes('.tmp-'));
    assert.deepEqual(leftovers, [], '不应留下临时文件');
  });
});

test('并发写同一路径：最终内容必须是某一次完整写入的值', async () => {
  await withTempDir(async (dir) => {
    const target = join(dir, 'last.txt');
    const N = 50;
    const values = Array.from({ length: N }, (_, i) => `payload-${i}-${'x'.repeat(64)}`);

    await Promise.all(values.map((v) => writeFileAtomic(target, v)));

    const { readTextFile } = await import('../src/fsx.js');
    const actual = await readTextFile(target);
    assert.ok(actual !== null, '文件应存在');
    assert.ok(
      values.includes(actual as string),
      '最终内容必须是某一次完整写入，不能是拼接或截断的结果',
    );
  });
});

test('并发写不同路径：互不干扰', async () => {
  await withTempDir(async (dir) => {
    const N = 40;

    await Promise.all(
      Array.from({ length: N }, (_, i) => writeFileAtomic(join(dir, `f${i}.txt`), `content-${i}`)),
    );

    const { readTextFile } = await import('../src/fsx.js');
    for (let i = 0; i < N; i += 1) {
      assert.equal(await readTextFile(join(dir, `f${i}.txt`)), `content-${i}`);
    }
  });
});
