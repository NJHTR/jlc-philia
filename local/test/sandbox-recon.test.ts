/**
 * 侦察数据的解析与归属筛选（§17 第 50 步）。
 *
 * ★★★ 本轮最关键的实测发现：
 *   这台机器上有 `CodexSandboxOffline` / `CodexSandboxOnline` / `CodexSandboxUsers` ——
 *   **那是 Codex 的沙箱账号，不是我们的。**
 *
 *   若按"名字含 Sandbox"判断归属，会把它们报成孤儿 →
 *   **用户会删掉别人的东西。那比不检测更糟。**
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  OUR_ACCOUNT_PREFIX,
  OUR_GROUP_PREFIX,
  filterOurs,
  isOurAccount,
  isOurGroup,
  parseRecon,
  reconLimitations,
  toObservedState,
} from '../src/sandbox-recon.js';

// ══════════════════════════════════════════════════
// ★★★ 归属筛选：不能命中别人的账号
// ══════════════════════════════════════════════════

test('★★★ Codex 的沙箱账号**不是**我们的', () => {
  /*
   * 〔这是本轮最重要的断言〕
   * 实测这台机器上确实有这两个账号。若误判成我们的，
   * doctor 会把它们报成孤儿 —— 用户会删掉 Codex 的东西。
   */
  assert.equal(isOurAccount('CodexSandboxOffline'), false);
  assert.equal(isOurAccount('CodexSandboxOnline'), false);
  assert.equal(isOurGroup('CodexSandboxUsers'), false);
});

test('★★★ 我们的专有前缀命中', () => {
  assert.equal(isOurAccount('JlcSandbox'), true);
  assert.equal(isOurAccount('JlcSandboxOffline'), true);
  assert.equal(isOurGroup('JlcSandboxUsers'), true);
});

test('★★★ 前缀常量是 JlcSandbox（不是宽泛的 Sandbox）', () => {
  assert.equal(OUR_ACCOUNT_PREFIX, 'JlcSandbox');
  assert.equal(OUR_GROUP_PREFIX, 'JlcSandbox');
  assert.ok(!OUR_ACCOUNT_PREFIX.includes('*'));
});

test('★★★ 大小写敏感（Codex 是 Codex，不是 Jlc）', () => {
  assert.equal(isOurAccount('jlcsandbox'), false, '小写不该命中');
});

test('★★ 空字符串与无关名字都不命中', () => {
  assert.equal(isOurAccount(''), false);
  assert.equal(isOurAccount('Administrator'), false);
  assert.equal(isOurAccount('Guest'), false);
  assert.equal(isOurGroup('Administrators'), false);
});

// ══════════════════════════════════════════════════
// ★★★ 解析 NDJSON（用实测真实输出）
// ══════════════════════════════════════════════════

const REAL_OUTPUT = [
  '{"data":false,"kind":"elevated"}',
  '{"data":["Administrator","CodexSandboxOffline","CodexSandboxOnline","DefaultAccount","Guest","NJHTR","WDAGUtilityAccount"],"kind":"accounts"}',
  '{"data":["Administrators","Guests","Users","CodexSandboxUsers","__vmware__"],"kind":"groups"}',
  '{"data":"FwpmFilterEnum0 返回 0x8032xxxx（WFP 错误域，非 ACCESS_DENIED）—— 无法区分参数错误与枚举受限，未定性","kind":"wfp-unavailable"}',
].join('\n');

test('★★★ 解析实测输出：三个数据行都认得出', () => {
  const r = parseRecon(REAL_OUTPUT);
  assert.equal(r.elevated, false);
  assert.equal(r.accounts?.length, 7);
  assert.equal(r.groups?.length, 5);
  assert.equal(r.wfp.kind, 'unavailable');
  assert.equal(r.problems.length, 0);
});

test('★★★ WFP 的 "查不到" 与 "有规则" 区分开', () => {
  /*
   * 〔为什么这条重要〕
   * 若把"查不到"表示成空数组，doctor 会报"没有规则孤儿" ——
   * 那是**假的否定结论**。
   */
  const unavailable = parseRecon('{"kind":"wfp-unavailable","data":"x"}');
  assert.equal(unavailable.wfp.kind, 'unavailable');

  const empty = parseRecon('{"kind":"wfp-rules","data":[]}');
  assert.equal(empty.wfp.kind, 'ok');
  if (empty.wfp.kind === 'ok') assert.deepEqual(empty.wfp.rules, []);
});

test('★★★ filterOurs 只留下我们的（实测数据里一个都没有）', () => {
  const r = parseRecon(REAL_OUTPUT);
  const ours = filterOurs(r);
  assert.deepEqual(ours.accounts, [], '实测机器上没有我们的账号');
  assert.deepEqual(ours.groups, [], '实测机器上没有我们的组');
  assert.deepEqual(ours.wfpRules, [], 'WFP 查不到 → 空');
});

test('★★★ Codex 的账号不会出现在 filterOurs 的结果里', () => {
  const r = parseRecon(REAL_OUTPUT);
  const ours = filterOurs(r);
  assert.equal(ours.accounts.includes('CodexSandboxOffline'), false);
  assert.equal(ours.groups.includes('CodexSandboxUsers'), false);
});

test('★★★ 混入我们的账号时能正确筛出', () => {
  const ndjson = [
    '{"kind":"accounts","data":["CodexSandboxOffline","JlcSandbox","NJHTR"]}',
    '{"kind":"groups","data":["CodexSandboxUsers","JlcSandboxUsers"]}',
  ].join('\n');
  const ours = filterOurs(parseRecon(ndjson));
  assert.deepEqual(ours.accounts, ['JlcSandbox']);
  assert.deepEqual(ours.groups, ['JlcSandboxUsers']);
});

// ══════════════════════════════════════════════════
// ★★ 逐行容错
// ══════════════════════════════════════════════════

test('★★ 坏行不影响其它行', () => {
  const ndjson = [
    '{"kind":"elevated","data":true}',
    'this is not json',
    '{"kind":"accounts","data":["A"]}',
  ].join('\n');
  const r = parseRecon(ndjson);
  assert.equal(r.elevated, true);
  assert.deepEqual(r.accounts, ['A']);
  assert.equal(r.problems.length, 1);
});

test('★★ 未知 kind 记进 problems', () => {
  const r = parseRecon('{"kind":"something-new","data":1}');
  assert.equal(r.problems.length, 1);
  assert.match(r.problems[0] ?? '', /未知的 kind/);
});

test('★★ 类型不对的 data 记进 problems', () => {
  const r = parseRecon('{"kind":"accounts","data":[1,2]}');
  assert.equal(r.accounts, null);
  assert.equal(r.problems.length, 1);
});

test('★★ 空输入 → 全部 null/未报告', () => {
  const r = parseRecon('');
  assert.equal(r.elevated, null);
  assert.equal(r.accounts, null);
  assert.equal(r.groups, null);
  assert.equal(r.wfp.kind, 'not-reported');
});

// ══════════════════════════════════════════════════
// ★★★ 采集失败的诚实报告
// ══════════════════════════════════════════════════

test('★★★ 账号采集失败 → 记进 limitations', () => {
  /*
   * 〔为什么必须报〕
   * 采集失败会让 doctor 判不了 —— 若静默，"没发现孤儿"
   * 会被理解成"确实没有"。
   */
  const ndjson = [
    '{"kind":"accounts-error","data":"NetUserEnum 失败: 5"}',
    '{"kind":"groups","data":[]}',
  ].join('\n');
  const lim = reconLimitations(parseRecon(ndjson));
  assert.ok(lim.some((x) => x.includes('账号采集失败')));
});

test('★★★ accounts-error 的原因记进 problems（不只是 limitations）', () => {
  /*
   * 〔这条测试为什么存在〕
   * 破坏「不记 problems」抓不到 —— 因为原测试只断言 limitations，
   * 而那条来自 accounts === null，与 problems 是**两条独立路径**。
   *
   * 〔为什么要两条都保留〕
   *   · limitations：给用户看的"这次查不全"
   *   · problems：原始错误（诊断"为什么查不到"用）
   * 缺任一都会让排查变难。
   */
  const r = parseRecon('{"kind":"accounts-error","data":"NetUserEnum 失败: 5"}');
  assert.equal(r.accounts, null);
  assert.ok(
    r.problems.some((x) => x.includes('accounts-error')),
    `problems 应含原始错误，实际 ${JSON.stringify(r.problems)}`,
  );
});

test('★★★ WFP 查不到 → 记进 limitations（附原因）', () => {
  const lim = reconLimitations(parseRecon(REAL_OUTPUT));
  assert.ok(lim.some((x) => x.includes('WFP 规则查不到')));
  assert.ok(lim.some((x) => x.includes('0x8032')), '应带上实测的错误域');
});

test('★★★ 全都成功 → limitations 为空', () => {
  const ndjson = [
    '{"kind":"elevated","data":false}',
    '{"kind":"accounts","data":[]}',
    '{"kind":"groups","data":[]}',
    '{"kind":"wfp-rules","data":[]}',
  ].join('\n');
  assert.deepEqual(reconLimitations(parseRecon(ndjson)), []);
});

// ══════════════════════════════════════════════════
// ★★ toObservedState
// ══════════════════════════════════════════════════

test('★★★ toObservedState 只带我们的账号（不给 doctor 别人的）', () => {
  const r = parseRecon(REAL_OUTPUT);
  const observed = toObservedState(r, [{ path: 'C:\\x', exists: false }]);
  assert.deepEqual(observed.accounts, []);
  assert.deepEqual(observed.groups, []);
  assert.equal(observed.directoriesExist.length, 1);
});

test('★★★ toObservedState 保留我们的账号', () => {
  const r = parseRecon('{"kind":"accounts","data":["JlcSandbox","CodexSandboxOffline"]}');
  const observed = toObservedState(r, []);
  assert.deepEqual(observed.accounts, ['JlcSandbox']);
});
