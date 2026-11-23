import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  addWorkspace,
  canonicalize,
  listWorkspaces,
  removeWorkspace,
  renameWorkspace,
  resolveWorkspace,
  resolveWorkspaceById,
  workspaceStatus,
} from '../src/workspace.js';
import { ensureLayout } from '../src/paths.js';

async function withTemp(fn: (ctx: { root: string; base: string }) => Promise<void>): Promise<void> {
  const base = await mkdtemp(join(tmpdir(), 'jlc-ws-'));
  const root = join(base, 'home');
  await ensureLayout(root);
  try {
    await fn({ root, base });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

async function makeDir(base: string, name: string): Promise<string> {
  const p = join(base, name);
  await mkdir(p, { recursive: true });
  return p;
}

test('注册后返回稳定 uuid，且与别名、路径都不同', async () => {
  await withTemp(async ({ root, base }) => {
    const target = await makeDir(base, 'proj-a');
    const entry = await addWorkspace(root, 'jl', target);

    assert.equal(entry.name, 'jl');
    assert.equal(entry.path, target);
    assert.match(entry.id, /^[0-9a-f-]{36}$/);
    assert.notEqual(entry.id, entry.name);
    assert.notEqual(entry.id, entry.path);
  });
});

test('id 稳定：改指向后 id 与 createdAt 不变', async () => {
  await withTemp(async ({ root, base }) => {
    const a = await makeDir(base, 'a');
    const b = await makeDir(base, 'b');

    const first = await addWorkspace(root, 'proj', a);
    const second = await addWorkspace(root, 'proj', b);

    assert.equal(second.id, first.id);
    assert.equal(second.createdAt, first.createdAt);
    assert.equal(second.path, b);
    assert.equal((await listWorkspaces(root)).length, 1);
  });
});

test('改名保持 id 与路径', async () => {
  await withTemp(async ({ root, base }) => {
    const target = await makeDir(base, 'proj-a');
    const created = await addWorkspace(root, 'jl', target);
    const renamed = await renameWorkspace(root, 'jl', 'jianjian');

    assert.equal(renamed.id, created.id);
    assert.equal(renamed.path, created.path);
    assert.equal(renamed.name, 'jianjian');

    // 旧名解析失败，新名可用
    await assert.rejects(() => resolveWorkspace(root, 'jl'), /未注册/);
    assert.equal((await resolveWorkspace(root, 'jianjian')).id, created.id);

    // 引用方用 id 仍能解析——这正是"改名不破坏引用"
    assert.equal((await resolveWorkspaceById(root, created.id)).name, 'jianjian');
  });
});

test('路径经 realpath 规范化：`..` 与尾斜杠归一到同一路径', async () => {
  await withTemp(async ({ root, base }) => {
    const target = await makeDir(base, 'proj-a');
    const messy = join(base, 'proj-a', '..', 'proj-a') + '/';
    const entry = await addWorkspace(root, 'jl', messy);
    assert.equal(entry.path, target);
  });
});

test('同一真实目录不能被两个别名同时拥有（realpath 冲突）', async () => {
  await withTemp(async ({ root, base }) => {
    const target = await makeDir(base, 'proj-a');
    await addWorkspace(root, 'jl', target);
    await assert.rejects(
      () => addWorkspace(root, 'other', join(base, 'proj-a', '..', 'proj-a')),
      /已被工作区「jl」占用/,
    );
  });
});

test('符号链接指向同一目录会被判为冲突', async (t) => {
  await withTemp(async ({ root, base }) => {
    const target = await makeDir(base, 'real');
    const link = join(base, 'link');
    try {
      await symlink(target, link, 'dir');
    } catch {
      t.skip('当前环境不支持创建符号链接');
      return;
    }
    await addWorkspace(root, 'real', target);
    await assert.rejects(() => addWorkspace(root, 'linked', link), /已被工作区「real」占用/);
  });
});

test('拒绝不存在的路径', async () => {
  await withTemp(async ({ root }) => {
    await assert.rejects(() => addWorkspace(root, 'ghost', join(root, 'nope')), /路径不存在/);
  });
});

test('拒绝不是目录的路径', async () => {
  await withTemp(async ({ root, base }) => {
    const file = join(base, 'a.txt');
    await writeFile(file, 'x', 'utf8');
    await assert.rejects(() => addWorkspace(root, 'file', file), /不是目录/);
  });
});

test('拒绝非法别名', async () => {
  await withTemp(async ({ root, base }) => {
    const target = await makeDir(base, 'p');
    await assert.rejects(() => addWorkspace(root, '../evil', target), /工作区名称非法/);
    await assert.rejects(() => addWorkspace(root, 'a b', target), /工作区名称非法/);
    await assert.rejects(() => addWorkspace(root, '', target), /不能为空/);
  });
});

test('未注册别名解析抛错而不是返回空', async () => {
  await withTemp(async ({ root }) => {
    await assert.rejects(() => resolveWorkspace(root, 'missing'), /未注册的工作区/);
    await assert.rejects(() => resolveWorkspaceById(root, 'no-such-id'), /未注册的工作区 id/);
  });
});

test('删除别名', async () => {
  await withTemp(async ({ root, base }) => {
    const target = await makeDir(base, 'p');
    await addWorkspace(root, 'tmp', target);
    assert.equal(await removeWorkspace(root, 'tmp'), true);
    assert.equal(await removeWorkspace(root, 'tmp'), false);
    assert.deepEqual(await listWorkspaces(root), []);
    // 删除注册不删目录——目录仍存在
    assert.equal((await canonicalize(target)).existed, true);
  });
});

test('status 报告目录缺失但不修改记录', async () => {
  await withTemp(async ({ root, base }) => {
    const target = await makeDir(base, 'p');
    await addWorkspace(root, 'jl', target);
    assert.equal((await workspaceStatus(root, 'jl')).status, 'ok');

    // 目录被临时移走
    await rm(target, { recursive: true, force: true });
    assert.equal((await workspaceStatus(root, 'jl')).status, 'missing-dir');

    // 记录仍在，路径未被改写
    const entry = await resolveWorkspace(root, 'jl');
    assert.equal(entry.path, target);
    assert.equal((await listWorkspaces(root)).length, 1);
  });
});

test('status 报告路径被文件占用', async () => {
  await withTemp(async ({ root, base }) => {
    const target = await makeDir(base, 'p');
    await addWorkspace(root, 'jl', target);
    await rm(target, { recursive: true, force: true });
    await writeFile(target, 'now a file', 'utf8');
    assert.equal((await workspaceStatus(root, 'jl')).status, 'not-a-directory');
  });
});

test('注册表损坏时给出明确错误', async () => {
  await withTemp(async ({ root }) => {
    await writeFile(join(root, 'workspaces.json'), '{ not json', 'utf8');
    await assert.rejects(() => listWorkspaces(root), /不是合法 JSON/);
  });
});

test('旧版无 id 的记录在读取时补齐，且多次读取结果稳定', async () => {
  await withTemp(async ({ root, base }) => {
    const target = await makeDir(base, 'legacy');
    const legacy = {
      version: 1,
      workspaces: [
        { name: 'old', path: target, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' },
      ],
    };
    await writeFile(join(root, 'workspaces.json'), JSON.stringify(legacy), 'utf8');

    // 写入路径会触发迁移并持久化，之后 id 稳定
    const entry = await addWorkspace(root, 'new', target === target ? await makeDir(base, 'other') : target);
    const old = (await listWorkspaces(root)).find((w) => w.name === 'old');
    assert.ok(old, '旧记录仍在');
    assert.match(old.id, /^[0-9a-f-]{36}$/);

    const again = (await listWorkspaces(root)).find((w) => w.name === 'old');
    assert.equal(again?.id, old.id, 'id 在多次读取间稳定');
    assert.ok(entry.id);
  });
});

test('同名重名检测：注册表内 name 唯一', async () => {
  await withTemp(async ({ root, base }) => {
    const a = await makeDir(base, 'a');
    const b = await makeDir(base, 'b');
    await addWorkspace(root, 'one', a);
    await addWorkspace(root, 'one', b);
    const all = await listWorkspaces(root);
    assert.equal(all.length, 1);
    assert.equal(all[0]?.path, b);
  });
});
