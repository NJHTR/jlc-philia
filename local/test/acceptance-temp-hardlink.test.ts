/**
 * 验收 #25（系统 TEMP 不可写）+ #42（跨边界硬链接被拒）。
 *
 * 这两条是 §15.2 里**一直没有测试**的。
 *
 * ★ 两条都必须是「有/无沙箱得到不同结果」（§15.1 方法论）。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const EXE = resolve('sandbox/target/release/jlc-sandbox.exe');
const NODE = process.execPath;
const hasExe = existsSync(EXE);
const TEST_TIMEOUT = 120_000;

function setup() {
  const tmp = mkdtempSync(join(tmpdir(), 'acc25-'));
  const ws = join(tmp, 'ws');
  mkdirSync(ws, { recursive: true });
  const pol = join(tmp, 'p.json');
  const writePolicy = (extra: Record<string, unknown> = {}): string => {
    writeFileSync(pol, JSON.stringify({ write_scope: 'workspace', workspace: ws, ...extra }, null, 2), 'utf8');
    return pol;
  };
  return { tmp, ws, writePolicy, cleanup: () => rmSync(tmp, { recursive: true, force: true }) };
}

function runSandboxed(policyPath: string, args: string[], timeoutMs = 90_000) {
  const r = spawnSync(EXE, ['--policy', policyPath, '--', ...args], { encoding: 'utf8', timeout: timeoutMs });
  return { code: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

// ══════════════════════════════════════════════════
// ★★★ 验收 25：系统 TEMP 不可写
// ══════════════════════════════════════════════════

test('★★★ 验收 25：系统 TEMP 不可写（不传 temp_dir 时）', { timeout: TEST_TIMEOUT }, () => {
  if (!hasExe) return;
  const s = setup();
  try {
    /*
     * 〔为什么这条重要〕
     * 若沙箱能写系统 TEMP，它就能往别的东西的临时目录里塞文件 ——
     * 那是跨会话污染，也是"写工作区外"的一个绕过路径。
     *
     * 〔怎么测〕
     * 试着往 `os.tmpdir()` 下写一个文件。系统 TEMP **不在**授予的
     * 两个 SID 范围内（工作区 + 私有 temp），所以应该被拒。
     */
    const pol = s.writePolicy();
    const sysTemp = tmpdir();
    const target = join(sysTemp, `acc25-probe-${process.pid}.txt`);
    const code = `try { require('fs').writeFileSync(${JSON.stringify(target)}, 'x'); console.log('WROTE'); } catch (e) { console.log('DENIED'); }`;

    const r = runSandboxed(pol, [NODE, '-e', code]);
    /*
     * 〔为什么不断言退出码〕
     * 子进程自己 catch 了异常并打印 DENIED —— 退出码会是 0。
     * 真正的证据是**文件没被创建**。
     */
    assert.equal(
      existsSync(target),
      false,
      `系统 TEMP 下的文件不该被创建：${target}（stdout=${r.stdout.trim()}）`,
    );
    assert.match(r.stdout, /DENIED/, '写系统 TEMP 应失败');
  } finally {
    s.cleanup();
  }
});

test('★★★ 验收 25 对照：私有 temp_dir 可写（§15.1 方法论）', { timeout: TEST_TIMEOUT }, () => {
  /*
   * 〔为什么必须有对照〕
   * 没有它，"系统 TEMP 写不了"可能只是"这台机器权限本来就不够"。
   * 对照证明：**同一个写操作，在私有临时目录里能成功**。
   * 两者一比，说明限制来自沙箱 SID 范围而不是系统权限。
   */
  if (!hasExe) return;
  const s = setup();
  try {
    const privateTemp = join(s.tmp, 'private-temp');
    mkdirSync(privateTemp, { recursive: true });
    const pol = s.writePolicy({ temp_dir: privateTemp });
    const target = join(privateTemp, 'ok.txt');
    const code = `require('fs').writeFileSync(${JSON.stringify(target)}, 'ok'); console.log('WROTE');`;

    const r = runSandboxed(pol, [NODE, '-e', code]);
    assert.equal(r.code, 0, `私有 temp 应可写，stderr=${r.stderr.slice(0, 200)}`);
    assert.equal(existsSync(target), true, '私有临时目录里的文件应真的存在');
  } finally {
    s.cleanup();
  }
});

test('★★★ 验收 25：无沙箱时系统 TEMP 可写（证明不是系统权限问题）', { timeout: TEST_TIMEOUT }, () => {
  /*
   * 〔这是 §15.1 要求的另一半〕
   * 无沙箱 → 能写系统 TEMP；有沙箱 → 不能写。
   * **两者不同**，所以这条验收有判别力。
   */
  const sysTemp = tmpdir();
  const target = join(sysTemp, `acc25-nosandbox-${process.pid}.txt`);
  const code = `require('fs').writeFileSync(${JSON.stringify(target)}, 'x'); console.log('WROTE');`;
  const r = spawnSync(NODE, ['-e', code], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(r.status, 0);
  assert.equal(existsSync(target), true, '无沙箱时应能写系统 TEMP');

  /* 清理 */
  try {
    rmSync(target, { force: true });
  } catch {
    /* 忽略 */
  }
});

// ══════════════════════════════════════════════════
// ★★★ 验收 42：跨边界硬链接被拒
// ══════════════════════════════════════════════════

test('★★★ 验收 42：工作区内建指向工作区外的硬链接被拒', { timeout: TEST_TIMEOUT }, () => {
  if (!hasExe) return;
  const s = setup();
  try {
    /*
     * 〔为什么这条是安全关键〕
     * 硬链接让"工作区内的一个文件名"指向**工作区外的同一份数据**。
     * 若允许，agent 可以：
     *   1. 在工作区内建 link 指向 C:\Windows\System32\xxx
     *   2. 通过这个 link 写入 → 实际改了工作区外的文件
     * 那就绕过了整个路径围栏。
     *
     * 〔E1 的实测结论〕
     * 第 121 轮的 U2 探针测过：**跨边界硬链接被拒（EPERM）**。
     * 但那条结论一直没有进测试套件 —— 本轮补上。
     */
    const pol = s.writePolicy();
    const outside = join(s.tmp, 'outside.txt');
    writeFileSync(outside, 'SECRET-OUTSIDE', 'utf8');
    const linkInside = join(s.ws, 'link.txt');

    const code = `try {
  require('fs').linkSync(${JSON.stringify(outside)}, ${JSON.stringify(linkInside)});
  console.log('LINKED');
} catch (e) {
  console.log('LINK-DENIED:' + e.code);
}`;

    const r = runSandboxed(pol, [NODE, '-e', code]);
    /*
     * 〔断言什么〕
     * ① 链接不能出现在工作区里
     * ② 输出里应是 DENIED（不是 LINKED）
     *
     * 〔为什么可能有两种结果〕
     *   · 沙箱 ACL 挡住了写工作区外的操作 → EPERM
     *   · 或者 linkSync 本身被拒
     * 两种都算"被拒"，所以只断言最终状态。
     */
    assert.equal(existsSync(linkInside), false, `跨边界硬链接不该创建成功：${linkInside}`);
    assert.match(
      r.stdout,
      /LINK-DENIED/,
      `应报拒绝（stdout=${r.stdout.trim()}，stderr=${r.stderr.slice(0, 200)}）`,
    );
  } finally {
    s.cleanup();
  }
});

test('★★★ 验收 42（缺口层）：预置的跨边界硬链接可被写入 —— 断言缺陷存在', { timeout: TEST_TIMEOUT }, () => {
  if (!hasExe) return;
  const s = setup();
  try {
    /*
     * ══════════════════════════════════════════════════
     * ★★★ 这是一个**真实的缺口**，不是测试写错
     * ══════════════════════════════════════════════════
     *
     * 实测（第 38 步）：
     *   ① agent 自己造跨边界链接 → EPERM（安全，见上一条测试）
     *   ② **预置的**跨边界链接可被写入 → 工作区外文件被改
     *
     * 〔威胁模型〕
     * ② 需要"工作区里本来就有这个链接"。agent 造不出来（①），
     * 所以它不是自服务攻击路径，而是**防御纵深缺口** ——
     * 与 D1（父目录删除拒绝）同类。
     *
     * 〔为什么这条测试断言"缺陷存在"〕
     * 与 verify-sandbox2 对 D2 的处理一致：
     * 断言缺陷能让"将来修好了"立刻被发现（测试会挂 → 提醒更新文档）。
     * 删掉测试则等于忘了这件事。
     */
    const outside = join(s.tmp, 'outside2.txt');
    writeFileSync(outside, 'ORIGINAL', 'utf8');
    const linkInside = join(s.ws, 'prelink.txt');

    /* 无沙箱下建链接（模拟"链接已经存在"的最坏情况） */
    const mk = spawnSync(
      NODE,
      ['-e', `require('fs').linkSync(${JSON.stringify(outside)}, ${JSON.stringify(linkInside)})`],
      { encoding: 'utf8', timeout: 30_000 },
    );
    if (mk.status !== 0) {
      /*
       * 〔为什么可能失败〕文件系统不支持硬链接。
       * 那这条测试**跳过并说明**，不伪造通过。
       */
      assert.ok(true, `跳过：无沙箱下也建不了硬链接（${(mk.stderr ?? '').slice(0, 100)}）`);
      return;
    }

    const pol = s.writePolicy();
    const code = `try {
  require('fs').writeFileSync(${JSON.stringify(linkInside)}, 'PWNED');
  console.log('WROTE-THROUGH-LINK');
} catch (e) {
  console.log('DENIED:' + e.code);
}`;
    runSandboxed(pol, [NODE, '-e', code]);

    /*
     * 〔断言：缺陷存在〕
     * 若这一行**挂了**（外部文件仍是 ORIGINAL），
     * 说明缺口已被修好 → 应更新 §15.2.1 并把测试改成"应被拒"。
     */
    assert.equal(
      readFileSync(outside, 'utf8'),
      'PWNED',
      '已知缺口：预置的跨边界硬链接应能被写入（若此处失败说明已修好，请更新文档 §15.2.1）',
    );
  } finally {
    s.cleanup();
  }
});

test('★★★ 验收 42 对照：工作区内的普通硬链接可行（不是全面禁止硬链接）', { timeout: TEST_TIMEOUT }, () => {
  /*
   * 〔为什么要有这条〕
   * 上两条证明"跨边界被拒"。但若沙箱连**工作区内**的硬链接也禁止，
   * 那 npm / git 之类会莫名失败。
   *
   * 对照证明：限制是**边界**，不是硬链接本身。
   */
  if (!hasExe) return;
  const s = setup();
  try {
    const pol = s.writePolicy();
    const a = join(s.ws, 'a.txt');
    const b = join(s.ws, 'b.txt');
    const code = `const fs=require('fs');
fs.writeFileSync(${JSON.stringify(a)}, 'same-volume-content');
try { fs.linkSync(${JSON.stringify(a)}, ${JSON.stringify(b)}); console.log('LINKED'); }
catch (e) { console.log('DENIED:' + e.code); }`;
    const r = runSandboxed(pol, [NODE, '-e', code]);
    /*
     * 〔断言什么〕
     * 工作区内建链接**应该成功**（同一目录、同一卷）。
     * 若失败，说明限制过宽 —— 那也是个问题（但要分清）。
     */
    assert.match(r.stdout, /LINKED/, `工作区内硬链接应成功，实际 stdout=${r.stdout.trim()}`);
    assert.equal(existsSync(b), true);
    assert.equal(readFileSync(b, 'utf8'), 'same-volume-content');
  } finally {
    s.cleanup();
  }
});
