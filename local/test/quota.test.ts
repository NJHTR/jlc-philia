/**
 * 资源配额测试（§17 第 32 步）。
 *
 * ★★★ 实测结论：Job 配额在**嵌套**下仍然有效
 *   ACTIVE_PROCESS=1  → 第 2 次 Assign → 1816 ERROR_NOT_ENOUGH_QUOTA
 *   PROCESS_MEMORY=32MB，分配 256MB → 峰值卡 32MB，异常退出
 *   对照组（不限额）→ 峰值 331MB，正常退出
 *
 * 这**推翻**了 §8.1.5 的「配额可能同样无效」。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_LIMITS,
  describeQuotas,
  quotaStatus,
  unenforcedQuotaHint,
  unenforcedQuotas,
  validateLimits,
} from '../src/quota.js';

const MiB = 1024 * 1024;

// ══════════════════════════════════════════════════
// ★★★ 强制能力（实测结论）
// ══════════════════════════════════════════════════

test('★★★ windows 后端下 maxProcesses 是 enforced（实测）', () => {
  const s = quotaStatus({ maxProcesses: 4 }, 'windows-restricted-token');
  assert.equal(s.length, 1);
  assert.equal(s[0]?.enforcement, 'enforced');
  if (s[0] !== undefined) assert.match(s[0].note, /1816|ACTIVE_PROCESS/);
});

test('★★★ windows 后端下 maxProcessMemoryBytes 是 enforced（实测）', () => {
  const s = quotaStatus({ maxProcessMemoryBytes: 32 * MiB }, 'windows-restricted-token');
  assert.equal(s[0]?.enforcement, 'enforced');
  if (s[0] !== undefined) assert.match(s[0].note, /对照|峰值|PROCESS_MEMORY/);
});

test('★★★ 第 43 步：maxJobMemoryBytes 已实测有效', () => {
  /*
   * 〔命名为什么改过〕
   * 原来叫「验收 43：...」—— 那个「验收 43」指的是「第 43 步的验收」，
   * 但 .loop/verify-acceptance.cjs 把「验收 N」理解为**验收标准第 N 条**。
   * 于是它把这条当成验收 #43 的覆盖证据，而验收 #43 实际是
   * 「restricting 必须同时含 logonSid 与 Everyone」—— 两者毫无关系。
   *
   * **那是假阳性：看起来覆盖了，实际没覆盖。**
   * 改名后这条不再干扰验收核对（验收 #43 由 probe-p4.cjs 覆盖）。
   */
  /*
   * 〔历史〕第 32 步时它是 unknown —— 我们只测了 PROCESS_MEMORY，
   * 而"同族不等于同一个"是对的顾虑。
   *
   * 〔第 43 步实测〕JOB_MEMORY = 64 MB，2 个进程各分配 ~100 MB：
   *   → Job 峰值卡在 64.5 MB，两个进程退出码 0xFFFF0000。
   */
  const s = quotaStatus({ maxJobMemoryBytes: 64 * MiB }, 'windows-restricted-token');
  assert.equal(s[0]?.enforcement, 'enforced');
  if (s[0] !== undefined) assert.match(s[0].note, /实测有效/);
});

test('★★★ 没有 Job 的后端下 maxJobMemoryBytes 仍是 not-enforced', () => {
  const s = quotaStatus({ maxJobMemoryBytes: 64 * MiB }, 'none');
  assert.equal(s[0]?.enforcement, 'not-enforced');
});

test('★★★ 第 43 步：maxCpuTimeMs 已实测有效', () => {
  /*
   * 〔历史〕第 32 步时它是 unknown —— CPU 时间限制从未测过。
   *
   * 〔第 43 步实测〕PerJobUserTimeLimit = 2 秒，子进程忙循环 60 秒：
   *   → 实际 2.6 秒就结束。
   */
  const s = quotaStatus({ maxCpuTimeMs: 5000 }, 'windows-restricted-token');
  assert.equal(s[0]?.enforcement, 'enforced');
  if (s[0] !== undefined) assert.match(s[0].note, /实测有效/);
});

test('★★★ 没有 Job 的后端下 maxCpuTimeMs 是 not-enforced', () => {
  const s = quotaStatus({ maxCpuTimeMs: 5000 }, 'none');
  assert.equal(s[0]?.enforcement, 'not-enforced');
});

test('★★★ maxWallClockMs 是 enforced（定时器，不依赖 Job）', () => {
  const s = quotaStatus({ maxWallClockMs: 60_000 }, 'none');
  assert.equal(s[0]?.enforcement, 'enforced', '超时不依赖后端，任何后端都强制');
});

test('★★ 没有后端时 Job 配额都是 not-enforced', () => {
  const s = quotaStatus({ maxProcesses: 4, maxProcessMemoryBytes: 32 * MiB }, 'none');
  assert.equal(s.every((x) => x.enforcement === 'not-enforced'), true);
});

test('★★ 未实现的后端也是 not-enforced', () => {
  const s = quotaStatus({ maxProcesses: 4 }, 'linux-bwrap');
  assert.equal(s[0]?.enforcement, 'not-enforced');
});

test('★★ 未设置的配额不产生条目', () => {
  assert.deepEqual(quotaStatus({}, 'windows-restricted-token'), []);
});

// ══════════════════════════════════════════════════
// ★★★ 校验
// ══════════════════════════════════════════════════

test('★★★ maxProcesses=0 被拒（0 在 Win32 表示"不限制"）', () => {
  /*
   * 〔为什么这条重要〕
   * 用户写 0 很可能想说"一个都不许"，而 Win32 语义是"不限制"。
   * 语义歧义 → 拒绝比猜好。
   */
  const e = validateLimits({ maxProcesses: 0 });
  assert.notEqual(e, null);
  assert.match(String(e), /≥ 1|歧义/);
});

test('★★★ maxProcesses 负数被拒', () => {
  assert.notEqual(validateLimits({ maxProcesses: -1 }), null);
});

test('★★★ maxProcesses 非整数被拒', () => {
  assert.notEqual(validateLimits({ maxProcesses: 1.5 }), null);
});

test('★★ 合理值通过', () => {
  assert.equal(validateLimits({ maxProcesses: 4 }), null);
  assert.equal(validateLimits({ maxProcessMemoryBytes: 32 * MiB }), null);
  assert.equal(validateLimits({ maxProcesses: 4, maxProcessMemoryBytes: 32 * MiB }), null);
});

test('★★★ 内存上限小于 1 MiB 被拒（连启动都做不到）', () => {
  const e = validateLimits({ maxProcessMemoryBytes: 1000 });
  assert.notEqual(e, null);
  assert.match(String(e), /1 MiB/);
});

test('★★ 内存上限超出 1 TiB 被拒', () => {
  assert.notEqual(validateLimits({ maxProcessMemoryBytes: 1024 ** 5 }), null);
});

test('★★★ 进程内存 > Job 内存 被拒（前者永远先触发）', () => {
  const e = validateLimits({ maxProcessMemoryBytes: 128 * MiB, maxJobMemoryBytes: 64 * MiB });
  assert.notEqual(e, null);
  assert.match(String(e), /永远不会生效/);
});

test('★★ 进程内存 ≤ Job 内存 通过', () => {
  assert.equal(
    validateLimits({ maxProcessMemoryBytes: 64 * MiB, maxJobMemoryBytes: 64 * MiB }),
    null,
  );
});

test('★★ CPU 时间太小被拒', () => {
  assert.notEqual(validateLimits({ maxCpuTimeMs: 10 }), null);
});

test('★★ 墙钟超时太小被拒', () => {
  assert.notEqual(validateLimits({ maxWallClockMs: 10 }), null);
});

test('★★ 空配置通过', () => {
  assert.equal(validateLimits({}), null);
});

// ══════════════════════════════════════════════════
// ★★ 报告
// ══════════════════════════════════════════════════

test('★★ describeQuotas 用 ✓ ✗ ? 区分三种', () => {
  const s = quotaStatus(
    { maxProcesses: 4, maxCpuTimeMs: 1000, maxJobMemoryBytes: 64 * MiB },
    'windows-restricted-token',
  );
  const d = describeQuotas(s);
  /*
   * 〔第 43 步之后〕maxJobMemoryBytes 与 maxCpuTimeMs 都已是 enforced → ✓
   */
  assert.match(d, /✓ maxProcesses/);
  assert.match(d, /✓ maxJobMemoryBytes/);
  assert.match(d, /✓ maxCpuTimeMs/);
  assert.ok(!d.includes('?'), '第 43 步后所有配额都应是 ✓ 或 ✗，没有 ?');
});

test('★★ 未设配额时 describeQuotas 说"未设置"', () => {
  assert.match(describeQuotas([]), /未设置/);
});

test('★★★ unenforcedQuotas 只留未强制/未知的', () => {
  /*
   * 〔第 43 步之后〕maxCpuTimeMs 也是 enforced 了 ——
   * 所以用"没有 Job 的后端"来造缺口。
   */
  const s = quotaStatus(
    { maxProcesses: 4, maxCpuTimeMs: 1000, maxWallClockMs: 60_000 },
    'none',
  );
  const gaps = unenforcedQuotas(s);
  assert.equal(gaps.length, 2);
  assert.deepEqual(gaps.map((g) => g.name).sort(), ['maxCpuTimeMs', 'maxProcesses']);
});

test('★★★ 全部强制时 hint 为空（不刷屏）', () => {
  const s = quotaStatus({ maxProcesses: 4 }, 'windows-restricted-token');
  assert.equal(unenforcedQuotaHint(s), '');
});

test('★★★ 有缺口时 hint 明确列出', () => {
  /*
   * 〔第 43 步之后〕Windows 后端下所有 Job 配额都已 enforced ——
   * 用没有 Job 的后端来造缺口。
   */
  const s = quotaStatus({ maxProcesses: 4, maxCpuTimeMs: 1000 }, 'none');
  const h = unenforcedQuotaHint(s);
  assert.match(h, /未生效/);
  assert.match(h, /maxProcesses/);
  assert.match(h, /maxCpuTimeMs/);
  assert.match(h, /不要依赖它们做边界/);
});

test('★★ 无后端时 hint 把 Job 配额全列出来', () => {
  const s = quotaStatus({ maxProcesses: 4, maxProcessMemoryBytes: 32 * MiB }, 'none');
  const h = unenforcedQuotaHint(s);
  assert.match(h, /maxProcesses/);
  assert.match(h, /maxProcessMemoryBytes/);
});

// ══════════════════════════════════════════════════
// ★★ 默认
// ══════════════════════════════════════════════════

test('★★ DEFAULT_LIMITS 全不设（不给拍脑袋的默认）', () => {
  /*
   * 〔为什么〕
   * 合理配额取决于工作负载。给一个默认会让人以为"有保护"。
   */
  assert.deepEqual(DEFAULT_LIMITS, {});
  assert.deepEqual(quotaStatus(DEFAULT_LIMITS, 'windows-restricted-token'), []);
});
