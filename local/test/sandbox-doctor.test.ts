/**
 * 沙箱 doctor（§17 第 49 步，设计 §9.4）。
 *
 * 对应两条验收：
 *   #30 status 能列出已装内容（账号/组/规则/目录四项）
 *   #32 孤儿检测 —— marker 缺失但账号还在 → doctor 报出
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  MARKER_RELATIVE_PATH,
  checkNoAccountsInUnelevated,
  doctor,
  formatDoctor,
  probeDirectories,
  readMarker,
  type ObservedState,
  type SandboxMarker,
} from '../src/sandbox-doctor.js';

function setup() {
  const home = mkdtempSync(join(tmpdir(), 'doc-'));
  const markerDir = join(home, 'sandbox');
  mkdirSync(markerDir, { recursive: true });
  return {
    home,
    markerDir,
    writeMarker: (m: unknown): void => {
      writeFileSync(join(home, MARKER_RELATIVE_PATH.replace(/\//g, '\\')), JSON.stringify(m), 'utf8');
    },
    cleanup: () => rmSync(home, { recursive: true, force: true }),
  };
}

const EMPTY_OBSERVED: ObservedState = {
  accounts: [],
  groups: [],
  wfpRules: [],
  directoriesExist: [],
};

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

// ══════════════════════════════════════════════════
// ★★★ 验收 #32：孤儿检测（marker 缺失但账号还在）
// ══════════════════════════════════════════════════

test('★★★ 验收 32：marker 缺失但账号还在 → doctor 报出孤儿（error）', () => {
  /*
   * ★ 验收 #32 的逐字实现。
   *
   * 〔为什么曾经报"无实现"〕
   * doctor 在 §49–§51 就实现了，但测试名里没写「验收 32」标注，
   * 于是 .loop/verify-acceptance.cjs 看不到它 ——
   * 那是**追溯性缺失**，不是实现缺失。
   *
   * 〔为什么这是"最危险的状态"〕
   * 账号存在、对工作区有 ACL 授权，但**我们的代码认为"没装"**。
   * 没人知道它存在 —— 那是最难发现的安全残留。
   */
  /*
   * 〔为什么这是最危险的状态〕
   * 账号存在、对工作区有 ACL 授权，但**我们的代码认为"没装"**。
   * 没人知道它存在 —— 那是最难发现的安全残留。
   */
  const s = setup();
  try {
    const r = doctor(s.home, { ...EMPTY_OBSERVED, accounts: ['JlcSandbox'] });
    assert.equal(r.state, 'orphaned');
    assert.equal(r.severity, 'error');
    const f = r.findings.find((x) => x.kind === 'orphan-account');
    assert.notEqual(f, undefined);
    assert.match(f?.detail ?? '', /没人知道它存在/);
  } finally {
    s.cleanup();
  }
});

test('★★★ marker 缺失 + 只有组 → 也报孤儿', () => {
  const s = setup();
  try {
    const r = doctor(s.home, { ...EMPTY_OBSERVED, groups: ['JlcSandboxUsers'] });
    assert.equal(r.state, 'orphaned');
    assert.notEqual(r.findings.find((x) => x.kind === 'orphan-group'), undefined);
  } finally {
    s.cleanup();
  }
});

test('★★★ marker 缺失 + WFP 规则还在 → 报孤儿（网络策略可能仍生效）', () => {
  const s = setup();
  try {
    const r = doctor(s.home, { ...EMPTY_OBSERVED, wfpRules: ['jlc-sandbox-block'] });
    assert.equal(r.state, 'orphaned');
    const f = r.findings.find((x) => x.kind === 'orphan-wfp-rule');
    assert.match(f?.detail ?? '', /网络策略可能仍在生效/);
  } finally {
    s.cleanup();
  }
});

test('★★ marker 缺失 + 目录还在 → 报 warn（不是 error）', () => {
  /*
   * 〔为什么目录是 warn 而不是 error〕
   * 目录没有权限含义（就是一个空目录）—— 删掉就完事。
   * 账号/组/规则才有安全含义。
   */
  const s = setup();
  try {
    const r = doctor(s.home, {
      ...EMPTY_OBSERVED,
      directoriesExist: [{ path: 'C:\\sandbox', exists: true }],
    });
    assert.equal(r.state, 'orphaned');
    assert.equal(r.severity, 'warn');
  } finally {
    s.cleanup();
  }
});

// ══════════════════════════════════════════════════
// ★★★ 干净状态
// ══════════════════════════════════════════════════

test('★★★ marker 缺失 + 无残留 → not-installed（不是错误）', () => {
  /*
   * 〔为什么这里必须是 ok〕
   * "从没装过"是**正常状态**。
   * 若报成错误，每台没装过的机器都会看到红字。
   */
  const s = setup();
  try {
    const r = doctor(s.home, EMPTY_OBSERVED);
    assert.equal(r.state, 'not-installed');
    assert.equal(r.severity, 'ok');
    assert.equal(r.findings[0]?.kind, 'nothing-installed');
  } finally {
    s.cleanup();
  }
});

// ══════════════════════════════════════════════════
// ★★★ marker 正常时的比对
// ══════════════════════════════════════════════════

test('★★★ marker 与实际一致 → installed', () => {
  const s = setup();
  try {
    s.writeMarker(marker({ accounts: ['A'], groups: ['G'], wfpRules: ['W'] }));
    const r = doctor(s.home, { accounts: ['A'], groups: ['G'], wfpRules: ['W'], directoriesExist: [] });
    assert.equal(r.state, 'installed');
    assert.equal(r.severity, 'ok');
  } finally {
    s.cleanup();
  }
});

test('★★★ marker 里没有但实际有账号 → 孤儿', () => {
  const s = setup();
  try {
    s.writeMarker(marker({ accounts: ['A'] }));
    const r = doctor(s.home, { ...EMPTY_OBSERVED, accounts: ['A', 'Unexpected'] });
    assert.equal(r.state, 'orphaned');
    const f = r.findings.find((x) => x.subject === 'Unexpected');
    assert.equal(f?.kind, 'orphan-account');
  } finally {
    s.cleanup();
  }
});

test('★★★ marker 说有但实际没有 → 被外部删了', () => {
  const s = setup();
  try {
    s.writeMarker(marker({ accounts: ['A', 'B'] }));
    const r = doctor(s.home, { ...EMPTY_OBSERVED, accounts: ['A'] });
    assert.equal(r.state, 'orphaned');
    const f = r.findings.find((x) => x.subject === 'B');
    assert.equal(f?.kind, 'missing-account');
    assert.match(f?.detail ?? '', /被外部删了/);
  } finally {
    s.cleanup();
  }
});

test('★★ marker 里的目录不在 → warn（可重建）', () => {
  const s = setup();
  try {
    s.writeMarker(marker({ directories: ['C:\\sandbox\\tmp'] }));
    const r = doctor(s.home, {
      ...EMPTY_OBSERVED,
      directoriesExist: [{ path: 'C:\\sandbox\\tmp', exists: false }],
    });
    assert.equal(r.severity, 'warn');
    assert.equal(r.findings.find((x) => x.kind === 'missing-directory')?.kind, 'missing-directory');
  } finally {
    s.cleanup();
  }
});

// ══════════════════════════════════════════════════
// ★★★ marker 损坏
// ══════════════════════════════════════════════════

test('★★★ marker 不是合法 JSON → corrupt', () => {
  const s = setup();
  try {
    writeFileSync(join(s.home, MARKER_RELATIVE_PATH.replace(/\//g, '\\')), '{not json', 'utf8');
    const r = readMarker(s.home);
    assert.equal(r.kind, 'corrupt');
  } finally {
    s.cleanup();
  }
});

test('★★★ marker 缺 version → corrupt', () => {
  const s = setup();
  try {
    s.writeMarker({ installedAt: 'x', accounts: [] });
    const r = readMarker(s.home);
    assert.equal(r.kind, 'corrupt');
    if (r.kind === 'corrupt') assert.match(r.reason, /version/);
  } finally {
    s.cleanup();
  }
});

test('★★★ marker 的 accounts 不是字符串数组 → corrupt', () => {
  const s = setup();
  try {
    s.writeMarker({ version: 1, installedAt: 'x', accounts: [1, 2] });
    const r = readMarker(s.home);
    assert.equal(r.kind, 'corrupt');
  } finally {
    s.cleanup();
  }
});

test('★★★ marker 损坏时仍报残留账号（不能因为坏了就说没装）', () => {
  const s = setup();
  try {
    writeFileSync(join(s.home, MARKER_RELATIVE_PATH.replace(/\//g, '\\')), '{bad', 'utf8');
    const r = doctor(s.home, { ...EMPTY_OBSERVED, accounts: ['JlcSandbox'] });
    assert.equal(r.state, 'orphaned');
    assert.notEqual(r.findings.find((x) => x.kind === 'marker-corrupt'), undefined);
    assert.notEqual(r.findings.find((x) => x.kind === 'orphan-account'), undefined);
  } finally {
    s.cleanup();
  }
});

// ══════════════════════════════════════════════════
// ★★ 验收 #35：unelevated 不建账号
// ══════════════════════════════════════════════════

test('★★★ 验收 35：unelevated 的 marker 里没有账号 → null（合规）', () => {
  assert.equal(checkNoAccountsInUnelevated(marker({ accounts: [] })), null);
});

test('★★★ 验收 35（反向）：unelevated 的 marker 里却有账号 → 报错', () => {
  const f = checkNoAccountsInUnelevated(marker({ accounts: ['A'] }));
  assert.notEqual(f, null);
  assert.match(f?.detail ?? '', /E3/);
});

// ══════════════════════════════════════════════════
// ★★ 目录探测（本地可判）
// ══════════════════════════════════════════════════

test('★★ probeDirectories 正确判断存在与否', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'pd-'));
  try {
    const exists = join(tmp, 'yes');
    mkdirSync(exists);
    const r = probeDirectories([exists, join(tmp, 'no')]);
    assert.equal(r[0]?.exists, true);
    assert.equal(r[1]?.exists, false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ══════════════════════════════════════════════════
// ★★ 报告可读
// ══════════════════════════════════════════════════

test('★★ formatDoctor 列出状态与每条发现', () => {
  const s = setup();
  try {
    const r = doctor(s.home, { ...EMPTY_OBSERVED, accounts: ['JlcSandbox'] });
    const text = formatDoctor(r);
    assert.match(text, /orphaned/);
    assert.match(text, /orphan-account/);
    assert.match(text, /JlcSandbox/);
  } finally {
    s.cleanup();
  }
});
