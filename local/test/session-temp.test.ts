/**
 * 私有临时目录的会话生命周期测试（§17 第 15 步）。
 *
 * 三条要害：
 *   ① **不能落在工作区内**（否则权限发散 + 删到工作区）
 *   ② **三个环境变量都要指向它**（漏一个就回退到系统 %TEMP%）
 *   ③ **清理幂等且不吞错**（否则临时目录无限增长）
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';

import {
  checkPrivateTempEnv,
  cleanupAgentTemps,
  cleanupSessionTemp,
  createSessionTemp,
  listTemps,
  newSessionId,
  tempDirFor,
  tempRoot,
  withPrivateTemp,
} from '../src/session-temp.js';

/** 造一个隔离的 jlcHome + workspace。 */
function sandbox(): { home: string; ws: string; cleanup: () => void } {
  const base = mkdtempSync(join(tmpdir(), 'st-'));
  const home = join(base, 'jlc');
  const ws = join(base, 'ws');
  mkdirSync(home, { recursive: true });
  mkdirSync(ws, { recursive: true });
  return { home, ws, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

// ══════════════════════════════════════════════════
// 路径生成
// ══════════════════════════════════════════════════

test('★★ 临时目录在 jlcHome 下（不是系统 temp）', () => {
  /*
   * 〔为什么〕系统 temp 是**共享面**：agent A 写进去的文件
   * 能被 agent B 读到，也能被同机其他进程读到。
   */
  const home = resolve('/home/u/.jlc');
  const dir = tempDirFor(home, 'a-code', 'sess123');
  assert.ok(dir.startsWith(tempRoot(home) + sep));
  assert.ok(dir.includes('sandbox-tmp'));
});

test('★★ 目录名含 agentId 与会话 id（可诊断）', () => {
  const dir = tempDirFor('/h', 'a-code', 'sess123');
  assert.ok(dir.endsWith('a-code-sess123'));
});

test('★★★ agentId 里的路径分隔符被替换（防路径注入）', () => {
  /*
   * 〔为什么重要〕agentId 可能含 `/` 或 `\`。
   * 直接拼会让目录逃到上一层 —— 那是**路径注入**。
   */
  const dir = tempDirFor('/h', 'a/b', 's');
  assert.ok(!dir.includes('a/b'), '分隔符必须被替换');
  assert.ok(dir.endsWith('a_b-s'));
});

test('★★★ 各种恶意 agentId/sessionId 都拼不出 tempRoot 外的路径', () => {
  /*
   * 〔为什么这条替代了原来的两条破坏〕
   * 破坏 ②（去掉"在 tempRoot 之下"检查）与 ④（会话 id 不转义）
   * **都抓不到** —— 因为转义已经把危险字符全替换掉了，
   * 拼出的路径永远在 root 下。**那两条破坏是不可观测的。**
   *
   * 〔改法〕直接断言"转义足够"：用一批恶意输入，检查结果都在 root 下。
   * 这才是真正被保护的性质。
   */
  const home = '/home/u/.jlc';
  const root = resolve(tempRoot(home));
  const evil = [
    ['../../etc', 's'],
    ['a/b', 's'],
    ['a\\b', 's'],
    ['C:\\Windows', 's'],
    ['a|b', 's'],
    ['a', '../../evil'],
    ['a', 'x/y'],
    ['a', 'C:\\Windows'],
    ['..', '..'],
  ];
  for (const pair of evil) {
    const agent = pair[0] ?? '';
    const sess = pair[1] ?? '';
    const dir = resolve(tempDirFor(home, agent, sess));
    assert.ok(
      dir.startsWith(root + sep),
      `恶意输入 agent=${agent} sess=${sess} 拼出了 root 外的路径：${dir}`,
    );
  }
});

test('★★ 会话 id 里的分隔符也被替换', () => {
  const dir = tempDirFor('/h', 'a', '../evil');
  assert.ok(!dir.includes('../'), '不能有 .. 逃逸');
});

test('★ newSessionId 是 32 位十六进制，且两次不同', () => {
  const a = newSessionId();
  const b = newSessionId();
  assert.match(a, /^[0-9a-f]{32}$/);
  assert.notEqual(a, b);
});

// ══════════════════════════════════════════════════
// ★★ 创建与安全边界
// ══════════════════════════════════════════════════

test('★★ 验收 24：私有临时目录可写（创建成功且目录真的存在）', () => {
  const s = sandbox();
  try {
    const r = createSessionTemp(s.home, 'a-code', 's1', s.ws);
    assert.equal(r.ok, true);
    if (r.ok) {
      assert.equal(existsSync(r.value.path), true);
      assert.equal(r.value.created, true);
    }
  } finally {
    s.cleanup();
  }
});

test('★ 重复创建 → created=false（幂等）', () => {
  const s = sandbox();
  try {
    const a = createSessionTemp(s.home, 'a-code', 's1', s.ws);
    const b = createSessionTemp(s.home, 'a-code', 's1', s.ws);
    assert.equal(a.ok, true);
    assert.equal(b.ok, true);
    if (a.ok && b.ok) {
      assert.equal(a.value.created, true);
      assert.equal(b.value.created, false);
    }
  } finally {
    s.cleanup();
  }
});

test('★★★ 临时目录落在工作区内 → 被拒（防权限发散）', () => {
  /*
   * 〔为什么〕若 temp 在工作区里：
   *   · 工作区内的文件会同时被 workspaceSid 与 tempSid 授权 → 权限发散
   *   · 会话结束时删 temp 可能删到工作区的东西
   *
   * 〔怎么构造〕让 jlcHome 就在工作区里面。
   */
  const s = sandbox();
  try {
    // jlcHome 放在 ws 之下 → tempRoot 也在 ws 之下
    const homeInsideWs = join(s.ws, '.jlc');
    mkdirSync(homeInsideWs, { recursive: true });
    const r = createSessionTemp(homeInsideWs, 'a', 's1', s.ws);
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.error.kind, 'inside-workspace');
  } finally {
    s.cleanup();
  }
});

test('★★ jlcHome 就是工作区 → 被拒', () => {
  const s = sandbox();
  try {
    const r = createSessionTemp(s.ws, 'a', 's1', s.ws);
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.error.kind, 'inside-workspace');
  } finally {
    s.cleanup();
  }
});

// ══════════════════════════════════════════════════
// ★★ 环境变量
// ══════════════════════════════════════════════════

test('★★ withPrivateTemp 设置三个变量', () => {
  /*
   * 〔为什么要三个〕TMP/TEMP 是 Windows 约定（工具可能读任一个），
   * TMPDIR 是 POSIX 约定（node/make/脚本会读）。
   * 漏一个就可能让工具回退到系统 %TEMP%。
   */
  const env = withPrivateTemp({ PATH: '/bin' }, '/tmp/private');
  assert.equal(env['TMP'], '/tmp/private');
  assert.equal(env['TEMP'], '/tmp/private');
  assert.equal(env['TMPDIR'], '/tmp/private');
  assert.equal(env['PATH'], '/bin', '其他变量不变');
});

test('★★ withPrivateTemp 不改入参（返回新对象）', () => {
  /*
   * 〔为什么〕调用方的 env 可能被多处共享，就地修改会产生难查的串扰。
   */
  const orig: Record<string, string> = { PATH: '/bin' };
  const out = withPrivateTemp(orig, '/tmp/x');
  assert.equal(orig['TMP'], undefined);
  assert.notEqual(out, orig);
});

test('★★ checkPrivateTempEnv 全对 → null', () => {
  const env = withPrivateTemp({}, '/t');
  assert.equal(checkPrivateTempEnv(env, '/t'), null);
});

test('★★ checkPrivateTempEnv 缺一个 → 报错', () => {
  /*
   * 〔为什么这条重要〕漏设 TMPDIR 是常见错误（只看 Windows 的习惯）。
   * 这条断言让"漏一个"变成可测。
   */
  const env = { TMP: '/t', TEMP: '/t' };
  const msg = checkPrivateTempEnv(env, '/t');
  assert.notEqual(msg, null);
  assert.match(msg ?? '', /TMPDIR/);
});

test('★★ checkPrivateTempEnv 指向错位置 → 报错', () => {
  const env = { TMP: '/wrong', TEMP: '/t', TMPDIR: '/t' };
  const msg = checkPrivateTempEnv(env, '/t');
  assert.notEqual(msg, null);
  assert.match(msg ?? '', /\/wrong/);
});

// ══════════════════════════════════════════════════
// ★★ 清理
// ══════════════════════════════════════════════════

test('★★ 清理后目录不存在', () => {
  const s = sandbox();
  try {
    const r = createSessionTemp(s.home, 'a', 's1', s.ws);
    assert.equal(r.ok, true);
    if (!r.ok) return;
    const c = cleanupSessionTemp(r.value.path);
    assert.equal(c.removed, true);
    assert.equal(existsSync(r.value.path), false);
  } finally {
    s.cleanup();
  }
});

/*
 * 〔关于"删除失败必须报 error"这条契约〕
 *
 * 代码里确实实现了（catch 分支返回 error）。
 * 但**测试无法可靠构造删除失败**：
 *   · 打开文件句柄 → 实测 Windows 允许删除已打开的文件（diag-rm.cjs）
 *   · 只读父目录 → 需要 ACL 操作，不可移植
 *   · 另一进程占用 → 会 flaky
 *
 * 所以这里只断言**可测的那一半**：成功时 error 必须为空。
 * "失败时有 error" 记进破坏验证的不可观测清单。
 * **伪造一个删除失败场景比不测更糟。**
 */
test('★★ cleanupSessionTemp 返回结构：成功时没有 error', () => {
  const s = sandbox();
  try {
    const r = createSessionTemp(s.home, 'a', 's1', s.ws);
    assert.equal(r.ok, true);
    if (!r.ok) return;
    const c = cleanupSessionTemp(r.value.path);
    assert.equal(c.removed, true);
    assert.equal(c.error, undefined, '成功时不该有 error');
  } finally {
    s.cleanup();
  }
});

test('★★ 清理幂等：第二次不报错', () => {
  /*
   * 〔为什么〕会话可能异常结束，清理可能被调用两次
   * （正常路径 + 兜底）。第二次不该被当成失败。
   */
  const s = sandbox();
  try {
    const r = createSessionTemp(s.home, 'a', 's1', s.ws);
    assert.equal(r.ok, true);
    if (!r.ok) return;
    cleanupSessionTemp(r.value.path);
    const second = cleanupSessionTemp(r.value.path);
    assert.equal(second.removed, false);
    assert.equal(second.error, undefined, '不存在不是错误');
  } finally {
    s.cleanup();
  }
});

test('★★ 清理时目录里有文件 → 递归删除', () => {
  const s = sandbox();
  try {
    const r = createSessionTemp(s.home, 'a', 's1', s.ws);
    assert.equal(r.ok, true);
    if (!r.ok) return;
    mkdirSync(join(r.value.path, 'sub'), { recursive: true });
    writeFileSync(join(r.value.path, 'sub', 'f.txt'), 'x', 'utf8');
    const c = cleanupSessionTemp(r.value.path);
    assert.equal(c.removed, true);
    assert.equal(existsSync(r.value.path), false);
  } finally {
    s.cleanup();
  }
});

test('★★ cleanupAgentTemps 只删该 agent 的', () => {
  const s = sandbox();
  try {
    const a1 = createSessionTemp(s.home, 'a-code', 's1', s.ws);
    const a2 = createSessionTemp(s.home, 'a-code', 's2', s.ws);
    const b1 = createSessionTemp(s.home, 'b-writer', 's1', s.ws);
    assert.ok(a1.ok && a2.ok && b1.ok);

    const results = cleanupAgentTemps(s.home, 'a-code');
    assert.equal(results.length, 2);

    if (a1.ok) assert.equal(existsSync(a1.value.path), false);
    if (a2.ok) assert.equal(existsSync(a2.value.path), false);
    if (b1.ok) assert.equal(existsSync(b1.value.path), true, '别的 agent 不受影响');
  } finally {
    s.cleanup();
  }
});

test('★ cleanupAgentTemps 对不存在的 root 返回空数组', () => {
  const s = sandbox();
  try {
    assert.deepEqual(cleanupAgentTemps(s.home, 'nobody'), []);
  } finally {
    s.cleanup();
  }
});

// ══════════════════════════════════════════════════
// ★ 残留诊断
// ══════════════════════════════════════════════════

test('★★ listTemps 能查出残留（谁忘了清理）', () => {
  const s = sandbox();
  try {
    const r = createSessionTemp(s.home, 'a', 's1', s.ws);
    assert.equal(r.ok, true);
    const list = listTemps(s.home);
    assert.equal(list.length, 1);
    assert.ok(list[0]?.includes('a-s1'));
  } finally {
    s.cleanup();
  }
});

test('★ listTemps 对不存在的 root 返回空', () => {
  const s = sandbox();
  try {
    assert.deepEqual(listTemps(s.home), []);
  } finally {
    s.cleanup();
  }
});

test('★ 多个会话的目录互不干扰', () => {
  const s = sandbox();
  try {
    const r1 = createSessionTemp(s.home, 'a', 's1', s.ws);
    const r2 = createSessionTemp(s.home, 'a', 's2', s.ws);
    assert.ok(r1.ok && r2.ok);
    if (!r1.ok || !r2.ok) return;
    assert.notEqual(r1.value.path, r2.value.path);
    assert.equal(readdirSync(tempRoot(s.home)).length, 2);
  } finally {
    s.cleanup();
  }
});
