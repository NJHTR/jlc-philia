/**
 * 网络策略测试（§17 第 31 步）。
 *
 * ★★★ 核心事实：WFP 过滤器安装**实测需要管理员**
 *   FwpmEngineOpen0    → 0 ERROR_SUCCESS
 *   FwpmSubLayerAdd0   → 5 ERROR_ACCESS_DENIED
 *   FwpmFilterAdd0     → 5 ERROR_ACCESS_DENIED
 *
 * 所以本模块**不能强制网络隔离** —— 只能如实报告。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_NETWORK_POLICY,
  WINDOWS_WFP_UNELEVATED,
  checkNetwork,
  describeNetwork,
  networkEnforcementFor,
  unenforcedNetworkHint,
  withProxyBlackhole,
} from '../src/network-policy.js';

// ══════════════════════════════════════════════════
// ★★★ 强制能力判定
// ══════════════════════════════════════════════════

test('★★★ windows 受限令牌未提权 → no（实测结论）', () => {
  /*
   * 〔这是本轮最重要的断言〕
   * 实测：FwpmSubLayerAdd0 / FwpmFilterAdd0 都返回 5 (ACCESS_DENIED)。
   */
  assert.equal(networkEnforcementFor('windows-restricted-token', false), 'no');
  assert.equal(WINDOWS_WFP_UNELEVATED, 'no');
});

test('★★★ windows 提权 → unknown（不编 yes）', () => {
  /*
   * 〔为什么是 unknown 而不是 yes〕
   * 我们只实测了"未提权被拒"。
   * "提权能装"是从错误码**推断**的，没有实测。
   *
   * **推断不能写成实测。**
   */
  assert.equal(networkEnforcementFor('windows-restricted-token', true), 'unknown');
});

test('★★ 没有后端 → no', () => {
  assert.equal(networkEnforcementFor('none', false), 'no');
});

test('★★ fs-fence → no（围栏只管文件）', () => {
  assert.equal(networkEnforcementFor('fs-fence', false), 'no');
});

test('★★ 未实现的后端 → unknown（不编）', () => {
  /*
   * macOS / Linux 后端只有设计，没实现。
   * 说它们"能"或"不能"都是编。
   */
  assert.equal(networkEnforcementFor('macos-seatbelt', false), 'unknown');
  assert.equal(networkEnforcementFor('linux-bwrap', false), 'unknown');
  assert.equal(networkEnforcementFor('linux-landlock', false), 'unknown');
});

// ══════════════════════════════════════════════════
// ★★★ checkNetwork 的三种结果
// ══════════════════════════════════════════════════

test('★★★ deny + 未提权 → unenforced（不是 enforced，也不是错误）', () => {
  const v = checkNetwork({ kind: 'deny' }, 'windows-restricted-token', false);
  assert.equal(v.kind, 'unenforced');
  if (v.kind === 'unenforced') {
    assert.equal(v.enforcement, 'no');
    assert.match(v.reason, /ERROR_ACCESS_DENIED|未提权/);
  }
});

test('★★★ allow-all → not-needed（不需要强制）', () => {
  const v = checkNetwork({ kind: 'allow-all' }, 'windows-restricted-token', false);
  assert.equal(v.kind, 'not-needed');
});

test('★★★ allow-hosts → unenforced（§16 E2 未实现）', () => {
  const v = checkNetwork({ kind: 'allow-hosts', hosts: ['a.com'] }, 'windows-restricted-token', false);
  assert.equal(v.kind, 'unenforced');
  if (v.kind === 'unenforced') assert.match(v.reason, /E2|未实现/);
});

test('★★ unknown 强制能力的后端也报 unenforced', () => {
  /*
   * 〔为什么〕'unknown' 不等于 'yes'。
   * 没测过就不能声称强制了。
   */
  const v = checkNetwork({ kind: 'deny' }, 'linux-bwrap', false);
  assert.equal(v.kind, 'unenforced');
  if (v.kind === 'unenforced') {
    assert.equal(v.enforcement, 'unknown');
    assert.match(v.reason, /未实测/);
  }
});

// ══════════════════════════════════════════════════
// ★★★ 提示文本
// ══════════════════════════════════════════════════

test('★★★ unenforced 的提示明确说"不要假设网络被隔离"', () => {
  /*
   * 〔为什么需要〕
   * 若模型以为网络被隔离，它会把"连接失败"归因于沙箱 ——
   * 而实际可能是别的错。反过来也危险：它可能以为自己不能联网，而实际能。
   */
  const v = checkNetwork({ kind: 'deny' }, 'windows-restricted-token', false);
  const h = unenforcedNetworkHint(v);
  assert.match(h, /未被强制/);
  assert.match(h, /不要假设网络被隔离/);
});

test('★★ enforced / not-needed 时不产生提示', () => {
  assert.equal(unenforcedNetworkHint({ kind: 'not-needed', policy: { kind: 'allow-all' } }), '');
  assert.equal(unenforcedNetworkHint({ kind: 'enforced', policy: { kind: 'deny' } }), '');
});

test('★★ 提示以机器可解析的前缀开头', () => {
  const v = checkNetwork({ kind: 'deny' }, 'none', false);
  const h = unenforcedNetworkHint(v);
  assert.match(h, /^\[sandbox:/);
});

// ══════════════════════════════════════════════════
// ★★ 代理黑洞（礼貌性缓解）
// ══════════════════════════════════════════════════

test('★★★ withProxyBlackhole 设置所有代理变量', () => {
  const env = withProxyBlackhole({ PATH: '/x' });
  assert.equal(env['HTTP_PROXY'], 'http://127.0.0.1:1');
  assert.equal(env['http_proxy'], 'http://127.0.0.1:1');
  assert.equal(env['HTTPS_PROXY'], 'http://127.0.0.1:1');
  assert.equal(env['https_proxy'], 'http://127.0.0.1:1');
  assert.equal(env['ALL_PROXY'], 'http://127.0.0.1:1');
});

test('★★★ NO_PROXY 被清空（否则继承的例外会绕过黑洞）', () => {
  /*
   * 〔为什么这条重要〕
   * 若继承宿主的 NO_PROXY，那些域会**绕过**黑洞 —— 那就不是"全挡"了。
   */
  const env = withProxyBlackhole({ NO_PROXY: 'localhost,127.0.0.1', no_proxy: 'localhost' });
  assert.equal(env['NO_PROXY'], '');
  assert.equal(env['no_proxy'], '');
});

test('★★ 黑洞用 127.0.0.1:1 而不是不存在的主机名', () => {
  /*
   * 〔为什么〕端口 1 几乎不会有服务监听 → 连接立刻失败（快速失败）。
   * 用一个不存在的主机名要走 DNS 解析，会拖慢每条命令。
   */
  const env = withProxyBlackhole({});
  assert.match(env['HTTP_PROXY'] ?? '', /127\.0\.0\.1:1/);
});

test('★★ withProxyBlackhole 不改入参', () => {
  const orig: Record<string, string> = { PATH: '/x' };
  const out = withProxyBlackhole(orig);
  assert.equal(orig['HTTP_PROXY'], undefined);
  assert.notEqual(out, orig);
});

// ══════════════════════════════════════════════════
// ★ describeNetwork
// ══════════════════════════════════════════════════

test('★★ describeNetwork 三种都有人话', () => {
  assert.match(describeNetwork({ kind: 'deny' }), /全部拒绝/);
  assert.match(describeNetwork({ kind: 'allow-all' }), /全部允许/);
  assert.match(describeNetwork({ kind: 'allow-hosts', hosts: ['a', 'b'] }), /a, b/);
});

test('★ 默认策略是 deny', () => {
  assert.deepEqual(DEFAULT_NETWORK_POLICY, { kind: 'deny' });
});
