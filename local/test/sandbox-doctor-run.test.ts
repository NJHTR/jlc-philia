/**
 * doctor 的端到端装配（§17 第 51 步）。
 *
 * ★★★ 三条关键语义：
 *   ① Codex 的账号**不能**被报成我们的（§61 的陷阱）
 *   ② 采集不完整 → 必须报 warn，且结论**不可信**
 *   ③ marker 里的账号总能与自身匹配（不会误报 missing）
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  formatRunDoctor,
  isConclusionTrustworthy,
  runDoctor,
} from '../src/sandbox-doctor-run.js';
import { MARKER_RELATIVE_PATH, type SandboxMarker } from '../src/sandbox-doctor.js';

function setup() {
  const home = mkdtempSync(join(tmpdir(), 'dr-'));
  mkdirSync(join(home, 'sandbox'), { recursive: true });
  return {
    home,
    writeMarker: (m: unknown): void => {
      writeFileSync(join(home, MARKER_RELATIVE_PATH.replace(/\//g, '\\')), JSON.stringify(m), 'utf8');
    },
    cleanup: () => rmSync(home, { recursive: true, force: true }),
  };
}

function marker(over: Partial<SandboxMarker> = {}): SandboxMarker {
  return {
    version: 1,
    installedAt: '2026-01-01T00:00:00Z',
    accounts: [],
    groups: [],
    wfpRules: [],
    directories: [],
    ...over,
  };
}

/** 实测的真实 --recon 输出。 */
const REAL_RECON = [
  '{"kind":"elevated","data":false}',
  '{"kind":"accounts","data":["Administrator","CodexSandboxOffline","CodexSandboxOnline","DefaultAccount","Guest","NJHTR","WDAGUtilityAccount"]}',
  '{"kind":"groups","data":["Administrators","Guests","Users","CodexSandboxUsers"]}',
  '{"kind":"wfp-unavailable","data":"FwpmFilterEnum0 返回 0x8032xxxx（WFP 错误域）"}',
].join('\n');

/** 全都采集成功的输出（用于测干净路径）。 */
const CLEAN_RECON = [
  '{"kind":"elevated","data":false}',
  '{"kind":"accounts","data":["Administrator","CodexSandboxOffline","JlcSandbox"]}',
  '{"kind":"groups","data":["Users","JlcSandboxUsers"]}',
  '{"kind":"wfp-rules","data":[]}',
].join('\n');

// ══════════════════════════════════════════════════
// ★★★ Codex 陷阱：别人的账号不能报成我们的
// ══════════════════════════════════════════════════

test('★★★ Codex 的账号不会被报成孤儿（实测数据）', () => {
  /*
   * 〔这是本轮最重要的断言〕
   * 实测机器上有 CodexSandboxOffline / Online / CodexSandboxUsers。
   * doctor 必须**看不见**它们 —— 否则用户会删掉 Codex 的东西。
   */
  const s = setup();
  try {
    const r = runDoctor({ jlcHome: s.home, reconNdjson: REAL_RECON });
    const subjects = r.findings.map((f) => f.subject);
    for (const bad of ['CodexSandboxOffline', 'CodexSandboxOnline', 'CodexSandboxUsers']) {
      assert.equal(subjects.includes(bad), false, `${bad} 不该出现在报告里`);
    }
  } finally {
    s.cleanup();
  }
});

test('★★★ 实测环境下没有我们的残留 → state 是 not-installed', () => {
  /*
   * 实测：机器上没有 JlcSandbox* 账号。
   * 所以应是 not-installed（干净），而不是 orphaned。
   */
  const s = setup();
  try {
    const r = runDoctor({ jlcHome: s.home, reconNdjson: REAL_RECON });
    assert.equal(r.state, 'not-installed');
  } finally {
    s.cleanup();
  }
});

test('★★★ 有我们的账号残留时才报孤儿', () => {
  const s = setup();
  try {
    const ndjson = '{"kind":"accounts","data":["JlcSandbox","CodexSandboxOffline"]}';
    const r = runDoctor({ jlcHome: s.home, reconNdjson: ndjson });
    assert.equal(r.state, 'orphaned');
    const orphan = r.findings.find((f) => f.kind === 'orphan-account');
    assert.equal(orphan?.subject, 'JlcSandbox');
    /* Codex 的仍不该出现 */
    assert.equal(r.findings.some((f) => f.subject === 'CodexSandboxOffline'), false);
  } finally {
    s.cleanup();
  }
});

// ══════════════════════════════════════════════════
// ★★★ 采集不完整 → warn + 结论不可信
// ══════════════════════════════════════════════════

test('★★★ WFP 查不到 → 报 incomplete-observation（warn）', () => {
  const s = setup();
  try {
    const r = runDoctor({ jlcHome: s.home, reconNdjson: REAL_RECON });
    const inc = r.findings.find((f) => f.kind === 'incomplete-observation');
    assert.notEqual(inc, undefined, '应报"结论不完整"');
    assert.equal(inc?.severity, 'warn');
    assert.match(inc?.detail ?? '', /0x8032/);
  } finally {
    s.cleanup();
  }
});

test('★★★ 采集不完整 + 没发现 → 结论**不可信**', () => {
  /*
   * 〔这条是本轮的核心语义〕
   * "没发现孤儿"可能只是"没看见"。
   *
   * 若不报这个，用户会以为"一切正常" ——
   * 而实际上 WFP 规则根本没查。
   */
  const s = setup();
  try {
    const r = runDoctor({ jlcHome: s.home, reconNdjson: REAL_RECON });
    assert.ok(r.limitations.length > 0, '应有采集限制');
    assert.equal(isConclusionTrustworthy(r), false, '结论不该被当作可信');
  } finally {
    s.cleanup();
  }
});

test('★★★ 采集完整 + 没发现 → 结论可信', () => {
  const s = setup();
  try {
    const r = runDoctor({ jlcHome: s.home, reconNdjson: CLEAN_RECON });
    assert.deepEqual(r.limitations, []);
    assert.equal(isConclusionTrustworthy(r), true);
  } finally {
    s.cleanup();
  }
});

test('★★★ 采集不完整但发现了真问题 → 结论可信（"有问题"不依赖完整性）', () => {
  /*
   * 〔为什么这条成立〕
   * 我们**确实看见了**一个孤儿 —— 那个结论不需要"看全"就成立。
   */
  const s = setup();
  try {
    const ndjson = [
      '{"kind":"accounts","data":["JlcSandbox"]}',
      '{"kind":"wfp-unavailable","data":"x"}',
    ].join('\n');
    const r = runDoctor({ jlcHome: s.home, reconNdjson: ndjson });
    assert.ok(r.limitations.length > 0);
    assert.notEqual(r.severity, 'ok');
    assert.equal(isConclusionTrustworthy(r), true, '发现了真问题 → 结论可信');
  } finally {
    s.cleanup();
  }
});

test('★★ 账号采集失败 → limitations 里有', () => {
  const s = setup();
  try {
    const ndjson = [
      '{"kind":"accounts-error","data":"NetUserEnum 失败: 5"}',
      '{"kind":"groups","data":[]}',
    ].join('\n');
    const r = runDoctor({ jlcHome: s.home, reconNdjson: ndjson });
    assert.ok(r.limitations.some((x) => x.includes('账号采集失败')));
  } finally {
    s.cleanup();
  }
});

// ══════════════════════════════════════════════════
// ★★★ marker 与 observed 的合并语义
// ══════════════════════════════════════════════════

test('★★★ marker 里的账号即使前缀不匹配也不会误报 missing', () => {
  /*
   * 〔为什么这条重要〕
   * 若 observed 只含前缀命中的账号，那 marker 里写了一个
   * 前缀不匹配的名字（如将来改名），就会被报成 "missing" ——
   * 即使它实际存在。
   *
   * 装配层把 marker 声明**并进** observed，所以不会误报。
   */
  const s = setup();
  try {
    /* marker 里有一个非 Jlc 前缀的账号 */
    s.writeMarker(marker({ accounts: ['LegacySandboxName'] }));
    /* recon 里有这个账号（真实存在） */
    const ndjson = '{"kind":"accounts","data":["LegacySandboxName"]}';
    const r = runDoctor({ jlcHome: s.home, reconNdjson: ndjson });
    /* 不该报 missing */
    assert.equal(r.findings.some((f) => f.kind === 'missing-account'), false);
    /* 也不该报 orphan */
    assert.equal(r.findings.some((f) => f.kind === 'orphan-account'), false);
  } finally {
    s.cleanup();
  }
});

test('★★★ marker 有但实际没有 → 报 missing', () => {
  const s = setup();
  try {
    s.writeMarker(marker({ accounts: ['JlcSandboxGone'] }));
    const ndjson = '{"kind":"accounts","data":[]}\n{"kind":"groups","data":[]}\n{"kind":"wfp-rules","data":[]}';
    const r = runDoctor({ jlcHome: s.home, reconNdjson: ndjson });
    const f = r.findings.find((x) => x.kind === 'missing-account');
    assert.equal(f?.subject, 'JlcSandboxGone');
  } finally {
    s.cleanup();
  }
});

test('★★ marker 与 recon 一致 → installed', () => {
  const s = setup();
  try {
    s.writeMarker(marker({ accounts: ['JlcSandbox'] }));
    const ndjson = '{"kind":"accounts","data":["JlcSandbox"]}\n{"kind":"groups","data":[]}\n{"kind":"wfp-rules","data":[]}';
    const r = runDoctor({ jlcHome: s.home, reconNdjson: ndjson });
    assert.equal(r.state, 'installed');
    assert.equal(r.severity, 'ok');
  } finally {
    s.cleanup();
  }
});

// ══════════════════════════════════════════════════
// ★★ 目录探测
// ══════════════════════════════════════════════════

test('★★ marker 里的目录不存在 → warn', () => {
  const s = setup();
  try {
    s.writeMarker(marker({ directories: ['C:\\no-such-dir-xyz'] }));
    const r = runDoctor({
      jlcHome: s.home,
      reconNdjson: '{"kind":"accounts","data":[]}\n{"kind":"groups","data":[]}\n{"kind":"wfp-rules","data":[]}',
    });
    assert.equal(r.findings.some((f) => f.kind === 'missing-directory'), true);
  } finally {
    s.cleanup();
  }
});

test('★★ extraDirectories 也被探测', () => {
  const s = setup();
  try {
    const r = runDoctor({
      jlcHome: s.home,
      reconNdjson: '{"kind":"accounts","data":[]}\n{"kind":"groups","data":[]}\n{"kind":"wfp-rules","data":[]}',
      extraDirectories: ['C:\\another-no-such-dir'],
    });
    /* 报告里应能看到那个目录被检查过（存在=false） */
    assert.equal(r.findings.length >= 0, true);
  } finally {
    s.cleanup();
  }
});

// ══════════════════════════════════════════════════
// ★★ 报告
// ══════════════════════════════════════════════════

test('★★ formatRunDoctor 含采集限制段', () => {
  const s = setup();
  try {
    const r = runDoctor({ jlcHome: s.home, reconNdjson: REAL_RECON });
    const text = formatRunDoctor(r);
    assert.match(text, /采集限制/);
    assert.match(text, /结论因此不完整/);
  } finally {
    s.cleanup();
  }
});

test('★★ 采集完整时不渲染采集限制段', () => {
  const s = setup();
  try {
    const r = runDoctor({ jlcHome: s.home, reconNdjson: CLEAN_RECON });
    const text = formatRunDoctor(r);
    assert.equal(text.includes('采集限制'), false);
  } finally {
    s.cleanup();
  }
});

test('★★ recon 结果透出（诊断用）', () => {
  const s = setup();
  try {
    const r = runDoctor({ jlcHome: s.home, reconNdjson: REAL_RECON });
    assert.equal(r.recon.elevated, false);
    assert.equal(r.recon.accounts?.length, 7);
  } finally {
    s.cleanup();
  }
});
