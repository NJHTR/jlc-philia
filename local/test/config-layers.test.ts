/**
 * 配置分层测试（A45–A49）。
 *
 * 覆盖 `docs/replication/11-k2-config.md` 的采纳点：
 *   A45 分层配置栈（低优先级默认、高优先级覆盖）
 *   A46 需求层优先于用户偏好，且带来源
 *   A47 hooks 冲突 fail closed
 *   A48 严格校验：未知字段报错
 *   A49 配置写入原子（复用 fsx.writeFileAtomic —— 见 I32 答复）
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  resolveLayers,
  tracePath,
  findUnknownFields,
  assertStrict,
  findHookConflicts,
  KNOWN_PATHS,
  type ConfigLayer,
} from '../src/config-layers.js';
import { writeFileAtomic } from '../src/fsx.js';
import { mkdtemp, rm, readFile, mkdir, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// ── A45 分层合并 ──────────────────────────────────

test('单层：值原样出来', () => {
  const r = resolveLayers([
    { name: 'user', kind: 'preference', value: { agent: { wakeIntervalSeconds: 30 } } },
  ]);
  assert.deepEqual(r.value, { agent: { wakeIntervalSeconds: 30 } });
});

test('同性质内：后面的层覆盖前面的', () => {
  const r = resolveLayers([
    { name: 'project', kind: 'preference', value: { agent: { wakeIntervalSeconds: 30 } } },
    { name: 'projectLocal', kind: 'preference', value: { agent: { wakeIntervalSeconds: 5 } } },
  ]);
  assert.deepEqual(r.value, { agent: { wakeIntervalSeconds: 5 } });
});

test('嵌套对象深合并（不是整体替换）', () => {
  const r = resolveLayers([
    { name: 'a', kind: 'preference', value: { agent: { wakeIntervalSeconds: 30 } } },
    { name: 'b', kind: 'preference', value: { agent: { idleProactive: true } } },
  ]);
  assert.deepEqual(r.value, {
    agent: { wakeIntervalSeconds: 30, idleProactive: true },
  });
});

test('default 层最弱：preference 覆盖它', () => {
  const r = resolveLayers([
    { name: 'defaults', kind: 'default', value: { agent: { wakeIntervalSeconds: 60 } } },
    { name: 'user', kind: 'preference', value: { agent: { wakeIntervalSeconds: 10 } } },
  ]);
  assert.deepEqual(r.value, { agent: { wakeIntervalSeconds: 10 } });
});

test('层顺序不影响性质：default 给在后面也仍然最弱', () => {
  const r = resolveLayers([
    { name: 'user', kind: 'preference', value: { agent: { wakeIntervalSeconds: 10 } } },
    { name: 'defaults', kind: 'default', value: { agent: { wakeIntervalSeconds: 60 } } },
  ]);
  assert.deepEqual(r.value, { agent: { wakeIntervalSeconds: 10 } }, 'default 不该覆盖 preference');
});

// ── ★★ A46 需求层 ─────────────────────────────────

test('★★ 需求层覆盖用户偏好', () => {
  const r = resolveLayers([
    { name: 'user', kind: 'preference', value: { sandboxMode: 'danger-full-access' } },
    { name: 'requirements', kind: 'requirement', value: { sandboxMode: 'read-only' } },
  ]);
  assert.equal(r.value['sandboxMode'], 'read-only');
});

test('★★★ 关键：偏好层写得再靠后也不能覆盖需求层', () => {
  /*
   * 这是本模块的核心。若按顺序覆盖，用户层写在后面就能盖掉需求 ——
   * 那「需求」名不副实。性质必须压过顺序。
   */
  const r = resolveLayers([
    { name: 'requirements', kind: 'requirement', value: { sandboxMode: 'read-only' } },
    { name: 'user', kind: 'preference', value: { sandboxMode: 'danger-full-access' } },
  ]);
  assert.equal(r.value['sandboxMode'], 'read-only', '需求层赢，尽管用户层在后面');
});

test('★★ 被否决的偏好值被记录（不只是静默丢弃）', () => {
  const r = resolveLayers([
    { name: 'user', kind: 'preference', value: { sandboxMode: 'danger-full-access' } },
    { name: 'requirements', kind: 'requirement', value: { sandboxMode: 'read-only' } },
  ]);
  /*
   * 〔为什么必须记录〕「我设了 X 但没生效」是最难查的问题。
   * 记录之后就能回答「你设的 danger-full-access 被 requirements 否决了」。
   *
   * 注意：user 先、requirements 后 —— requirements 赢，user 的值被覆盖但没进 overridden
   * （因为 overridden 记的是「偏好试图覆盖需求」）。反向顺序才产生 overridden。
   */
  assert.equal(r.value['sandboxMode'], 'read-only');

  /* 反向顺序：偏好试图覆盖需求 → overridden 有条目 */
  const r2 = resolveLayers([
    { name: 'requirements', kind: 'requirement', value: { sandboxMode: 'read-only' } },
    { name: 'user', kind: 'preference', value: { sandboxMode: 'danger-full-access' } },
  ]);
  assert.equal(r2.overridden.length, 1, '偏好试图覆盖需求要被记录');
  assert.equal(r2.overridden[0]!.path, 'sandboxMode');
  assert.equal(r2.overridden[0]!.layer, 'user');
  assert.equal(r2.overridden[0]!.value, 'danger-full-access');
  assert.equal(r2.overridden[0]!.by, 'requirements');
});

test('★★ 溯源：能回答「这个值来自哪一层」', () => {
  const r = resolveLayers([
    { name: 'user', kind: 'preference', value: { agent: { wakeIntervalSeconds: 30 } } },
    { name: 'requirements', kind: 'requirement', value: { sandboxMode: 'read-only' } },
  ]);

  const t1 = tracePath(r, 'agent.wakeIntervalSeconds');
  assert.ok(t1);
  assert.equal(t1.source, 'user');
  assert.equal(t1.kind, 'preference');

  const t2 = tracePath(r, 'sandboxMode');
  assert.ok(t2);
  assert.equal(t2.source, 'requirements');
  assert.equal(t2.kind, 'requirement');
});

test('溯源查不到时返回 undefined（空分支显式测）', () => {
  const r = resolveLayers([]);
  assert.equal(tracePath(r, 'nope'), undefined);
});

test('需求层之间：后面的需求覆盖前面的需求（同性质内按顺序）', () => {
  const r = resolveLayers([
    { name: 'reqA', kind: 'requirement', value: { sandboxMode: 'read-only' } },
    { name: 'reqB', kind: 'requirement', value: { sandboxMode: 'workspace-write' } },
  ]);
  assert.equal(r.value['sandboxMode'], 'workspace-write');
});

test('空层列表：得到空对象（空分支显式测）', () => {
  const r = resolveLayers([]);
  assert.deepEqual(r.value, {});
  assert.equal(r.traced.size, 0);
  assert.equal(r.overridden.length, 0);
});

// ── ★ A48 严格校验 ────────────────────────────────

test('已知字段不报错', () => {
  const unknown = findUnknownFields({ agent: { wakeIntervalSeconds: 30 } }, 'user');
  assert.deepEqual(unknown, []);
});

test('★ 未知字段被识别（拼写错误）', () => {
  /* 用户写了 sandbox_mode 而正确是 sandboxMode */
  const unknown = findUnknownFields({ sandbox_mode: 'read-only' }, 'user');
  assert.equal(unknown.length, 1);
  assert.equal(unknown[0]!.path, 'sandbox_mode');
  assert.equal(unknown[0]!.layer, 'user');
});

test('嵌套未知字段报全路径', () => {
  const unknown = findUnknownFields({ agent: { wakeIntervalSecond: 30 } }, 'user');
  assert.equal(unknown.length, 1);
  assert.equal(unknown[0]!.path, 'agent.wakeIntervalSecond');
});

test('★ assertStrict 有未知字段就抛错，错误里含路径与层名', () => {
  assert.throws(
    () => assertStrict({ sandbox_mode: 'x' }, 'user'),
    (e: Error) => {
      assert.match(e.message, /sandbox_mode/);
      assert.match(e.message, /user/);
      assert.match(e.message, /拼写错误/);
      return true;
    },
  );
});

test('assertStrict 全已知时不抛', () => {
  assert.doesNotThrow(() => assertStrict({ sandboxMode: 'read-only' }, 'requirements'));
});

test('未知对象族整棵报错（不下钻到不认识的族里）', () => {
  const unknown = findUnknownFields({ unknownFamily: { a: 1, b: 2 } }, 'user');
  assert.equal(unknown.length, 1);
  assert.equal(unknown[0]!.path, 'unknownFamily', '整棵报，不逐个叶子报');
});

test('KNOWN_PATHS 含需求层可约束的项（照 codex config_requirements）', () => {
  for (const p of ['sandboxMode', 'askForApproval', 'webSearchMode', 'reasoningEffort']) {
    assert.ok(KNOWN_PATHS.has(p), `${p} 应在 KNOWN_PATHS 里`);
  }
});

test('KNOWN_PATHS 含 hooks（第 2 步留的缺口）', () => {
  assert.ok(KNOWN_PATHS.has('hooks'), '钩子配置需要有来源');
});

// ── ★ A47 hooks 冲突 fail closed ──────────────────

test('★ 不同层占同一受管目录 → 冲突（fail closed）', () => {
  const conflicts = findHookConflicts([
    {
      name: 'user', kind: 'preference',
      value: { hooks: [{ id: 'h1', managedDir: '/tmp/shared', event: 'PreToolUse' }] },
    },
    {
      name: 'project', kind: 'preference',
      value: { hooks: [{ id: 'h2', managedDir: '/tmp/shared', event: 'PostToolUse' }] },
    },
  ]);
  assert.equal(conflicts.length, 1);
  assert.match(conflicts[0]!, /\/tmp\/shared/);
  assert.match(conflicts[0]!, /user\/h1/);
  assert.match(conflicts[0]!, /project\/h2/);
});

test('同一层内占同一目录不算冲突（同一个人自己安排的）', () => {
  const conflicts = findHookConflicts([
    {
      name: 'user', kind: 'preference',
      value: {
        hooks: [
          { id: 'h1', managedDir: '/tmp/x' },
          { id: 'h2', managedDir: '/tmp/x' },
        ],
      },
    },
  ]);
  assert.deepEqual(conflicts, []);
});

test('不同目录不冲突', () => {
  const conflicts = findHookConflicts([
    { name: 'user', kind: 'preference', value: { hooks: [{ id: 'h1', managedDir: '/a' }] } },
    { name: 'project', kind: 'preference', value: { hooks: [{ id: 'h2', managedDir: '/b' }] } },
  ]);
  assert.deepEqual(conflicts, []);
});

test('没有 hooks 字段时不冲突（空分支显式测）', () => {
  assert.deepEqual(findHookConflicts([
    { name: 'user', kind: 'preference', value: {} },
  ]), []);
});

test('hooks 不是数组时跳过（不崩）', () => {
  assert.deepEqual(findHookConflicts([
    { name: 'user', kind: 'preference', value: { hooks: 'not-an-array' } },
  ]), []);
});

test('缺 managedDir 的钩子不参与冲突判定', () => {
  const conflicts = findHookConflicts([
    { name: 'user', kind: 'preference', value: { hooks: [{ id: 'h1' }] } },
    { name: 'project', kind: 'preference', value: { hooks: [{ id: 'h2' }] } },
  ]);
  assert.deepEqual(conflicts, []);
});

// ── A49 原子写（答复 I32）─────────────────────────

test('★ I32 答复：原子写已存在，可直接复用', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'jlc-atomic-'));
  try {
    const f = join(dir, 'config.json');
    await writeFileAtomic(f, '{"a":1}');
    assert.equal(await readFile(f, 'utf8'), '{"a":1}');

    /* 覆盖写 */
    await writeFileAtomic(f, '{"a":2}');
    assert.equal(await readFile(f, 'utf8'), '{"a":2}');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('★ 原子写：目标是目录时失败，且不留半截临时文件', async () => {
  /*
   * 〔为什么这样测〕
   * 最初我假设「写不存在的目录会抛错」—— 错了：writeFileAtomic 会
   * mkdir(dirname, {recursive:true}) 自动建目录（fsx.ts:68），
   * 那是合理设计（配置目录首次写入本就不存在）。
   *
   * 真正的「不留半截」语义是：**写成功了但 rename 失败** ——
   * 那时必须把临时文件删掉。造法：目标是已存在的目录（fsx.ts:86 的预判）。
   */
  const dir = await mkdtemp(join(tmpdir(), 'jlc-atomic2-'));
  try {
    const okFile = join(dir, 'c.json');
    await writeFileAtomic(okFile, '{"ok":true}');

    /* 目标是一个已存在的目录 → rename 必失败 */
    const targetDir = join(dir, 'iam-a-directory');
    await mkdir(targetDir, { recursive: true });

    let threw = false;
    try {
      await writeFileAtomic(targetDir, 'bad');
    } catch {
      threw = true;
    }
    assert.equal(threw, true, '目标是目录时应失败');

    /* 既有文件不受影响 */
    assert.equal(await readFile(okFile, 'utf8'), '{"ok":true}', '失败的写不影响其他文件');

    /* 没有残留的 .tmp- 文件 */
    const leftovers = (await readdir(dir)).filter((n) => n.includes('.tmp-'));
    assert.deepEqual(leftovers, [], '失败后不该留下临时文件');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('原子写会自动创建父目录（不是缺陷，是设计）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'jlc-atomic3-'));
  try {
    const nested = join(dir, 'a', 'b', 'c.json');
    await writeFileAtomic(nested, '{"x":1}');
    assert.equal(await readFile(nested, 'utf8'), '{"x":1}');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ── 集成：需求层 + 严格校验 + 冲突一起用 ──────────

test('集成：需求否决偏好 + 溯源 + 记录否决', () => {
  const layers: ConfigLayer[] = [
    { name: 'defaults', kind: 'default', value: { agent: { wakeIntervalSeconds: 60 } } },
    { name: 'user', kind: 'preference', value: { agent: { wakeIntervalSeconds: 10 }, sandboxMode: 'danger-full-access' } },
    { name: 'requirements', kind: 'requirement', value: { sandboxMode: 'read-only', webSearchMode: 'off' } },
  ];

  /* 先校验严格性 */
  for (const l of layers) assertStrict(l.value, l.name);

  const r = resolveLayers(layers);

  assert.equal(r.value['sandboxMode'], 'read-only', '需求赢');
  assert.equal(r.value['webSearchMode'], 'off');
  assert.deepEqual(r.value['agent'], { wakeIntervalSeconds: 10 }, '偏好层正常生效');

  const agentTrace = tracePath(r, 'agent.wakeIntervalSeconds');
  assert.equal(agentTrace!.source, 'user');
  assert.equal(agentTrace!.kind, 'preference');

  const sandboxTrace = tracePath(r, 'sandboxMode');
  assert.equal(sandboxTrace!.source, 'requirements');
  assert.equal(sandboxTrace!.kind, 'requirement');
});
