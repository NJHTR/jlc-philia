import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  assertDictionaryContract,
  buildIndex,
  itemOf,
  itemsOf,
  loadDictionary,
  parseDictionary,
  validateDeclared,
} from '../src/dict.js';
import { DECLARED_CODES, DictCodes } from '../src/dict-codes.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const SHIPPED_DICT = resolve(join(HERE, '..', '..', 'dict', 'dict.json'));

test('随包字典通过契约校验', async () => {
  const dict = await loadDictionary(SHIPPED_DICT);
  const index = assertDictionaryContract(dict, DECLARED_CODES);
  assert.ok(index.byType.size > 0);
  assert.ok(dict.types.length >= 8);
});

test('排序稳定：同 sortOrder 时按原始顺序', () => {
  const dict = parseDictionary(
    JSON.stringify({
      version: 1,
      types: [
        {
          code: 'x.y',
          namespace: 'x',
          displayName: 'y',
          sortOrder: 0,
          items: [
            { code: 'B', displayName: 'b', sortOrder: 5 },
            { code: 'A', displayName: 'a', sortOrder: 5 },
            { code: 'C', displayName: 'c', sortOrder: 1 },
          ],
        },
      ],
    }),
  );
  const index = buildIndex(dict);
  assert.deepEqual(
    itemsOf(index, 'x.y').map((i) => i.code),
    ['C', 'B', 'A'],
  );
});

test('缺失项会使契约校验失败并聚合报告', () => {
  const dict = parseDictionary(
    JSON.stringify({
      version: 1,
      types: [
        {
          code: 'agent.disposition',
          namespace: 'agent',
          displayName: '投递',
          sortOrder: 0,
          items: [{ code: 'PENDING', displayName: '待处理', sortOrder: 0 }],
        },
      ],
    }),
  );
  const index = buildIndex(dict);
  const report = validateDeclared(index, [
    { typeCode: 'agent.disposition', itemCode: 'PENDING', from: 'a' },
    { typeCode: 'agent.disposition', itemCode: 'DECLINED', from: 'b' },
  ]);
  assert.equal(report.missing.length, 1);
  assert.equal(report.missing[0]?.itemCode, 'DECLINED');

  assert.throws(
    () =>
      assertDictionaryContract(dict, [
        { typeCode: 'agent.disposition', itemCode: 'DECLINED', from: 'b' },
      ]),
    /字典契约校验失败/,
  );
});

test('类型 code 必须以命名空间前缀开头', () => {
  assert.throws(
    () =>
      parseDictionary(
        JSON.stringify({
          version: 1,
          types: [
            { code: 'agent.disposition', namespace: 'sys', displayName: 'x', sortOrder: 0, items: [] },
          ],
        }),
      ),
    /必须.*开头/,
  );
});

test('重复 code 被拒绝', () => {
  assert.throws(
    () =>
      parseDictionary(
        JSON.stringify({
          version: 1,
          types: [
            {
              code: 'a.b',
              namespace: 'a',
              displayName: 'b',
              sortOrder: 0,
              items: [
                { code: 'X', displayName: 'x', sortOrder: 0 },
                { code: 'X', displayName: 'x2', sortOrder: 1 },
              ],
            },
          ],
        }),
      ),
    /重复/,
  );
});

test('itemOf 缺失抛错而不是返回 undefined', async () => {
  const dict = await loadDictionary(SHIPPED_DICT);
  const index = buildIndex(dict);
  assert.throws(() => itemOf(index, 'agent.disposition', 'NOPE'), /不存在项/);
  assert.throws(() => itemOf(index, 'nope.nope', 'X'), /未知字典类型/);
});

test('未知类型计入报告', () => {
  const dict = parseDictionary(JSON.stringify({ version: 1, types: [] }));
  const report = validateDeclared(buildIndex(dict), [
    { typeCode: 'ghost.type', itemCode: 'X', from: 'f' },
  ]);
  assert.deepEqual(report.unknownTypes, ['ghost.type']);
});

test('字典文件缺失给出明确错误', async () => {
  await assert.rejects(() => loadDictionary(join(tmpdir(), 'definitely-missing-dict.json')), /不存在/);
});

test('字典 jest：DictCodes 里的每个类型都在随包字典中存在', async () => {
  const dict = await loadDictionary(SHIPPED_DICT);
  const known = new Set(dict.types.map((t) => t.code));
  for (const code of Object.values(DictCodes)) {
    assert.ok(known.has(code), `字典中缺少类型：${code}`);
  }
});

test('写入临时坏字典时错误可读', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'jlc-dict-'));
  const file = join(dir, 'bad.json');
  await writeFile(file, '[[[', 'utf8');
  await assert.rejects(() => loadDictionary(file), /不是合法 JSON/);
  await rm(dir, { recursive: true, force: true });
});
