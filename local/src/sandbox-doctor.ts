/**
 * 沙箱状态检查与孤儿检测（§17 第 49 步，设计 §9.4 的 `doctor`）。
 *
 * ══════════════════════════════════════════════════
 * 它回答两个问题（对应验收 #30 与 #32）
 * ══════════════════════════════════════════════════
 *
 * **#30** `status` 能列出已装内容 —— 账号 / 组 / 规则 / 目录四项。
 *
 * **#32** 孤儿检测 —— **marker 缺失但账号还在** → doctor 报出。
 *
 * ══════════════════════════════════════════════════
 * ★★★ 为什么"孤儿"必须能被检测出来
 * ══════════════════════════════════════════════════
 *
 * `marker` 是我们在 `~/.jlc/sandbox/` 下写的一个文件，
 * 记录"我装了什么"。删掉 marker 但不删账号，就会留下一个
 * **没人知道它存在的账号**：
 *
 *   · 它还在登录页上（如果没隐藏）
 *   · 它还对工作区有 ACL 授权
 *   · 但我们的代码认为"没装"
 *
 * 那是**实打实的安全残留** —— 而且是最难发现的那一类。
 *
 * **所以孤儿检测不是"锦上添花"，而是卸载路径的必要补充。**
 *
 * ══════════════════════════════════════════════════
 * 本模块的边界
 * ══════════════════════════════════════════════════
 *
 * 查账号需要 `net user` / `NetUserEnum`；查 ACL 需要 Win32。
 * `local/` 是跨平台 TS —— 所以本模块做**判定与报告**，
 * 侦察数据由调用方（sandbox exe / CLI）采集后传入。
 *
 * 这与 `sandbox-diagnose.ts` 的分工一致。
 */

import { existsSync, readFileSync, statSync } from 'node:fs';

// ── ★ 已安装内容的形状 ──────────────────────────────

/**
 * marker 文件的内容 —— 记录"我们装了什么"。
 *
 * 〔为什么需要它〕
 * 没有 marker 就无法区分"我们装的账号"与"用户自己建的账号"。
 * 而卸载/孤儿检测都依赖那个区分。
 */
export interface SandboxMarker {
  /** marker 格式版本（将来迁移用）。 */
  version: number;
  /** 安装时间（ISO）。 */
  installedAt: string;
  /**
   * 我们创建的沙箱账号名。
   *
   * 〔为什么可能为空数组〕
   * unelevated 路径**不建账号**（验收 #35）。
   */
  accounts: readonly string[];
  /** 我们创建的组名。 */
  groups: readonly string[];
  /**
   * WFP 规则标识（若装过）。
   *
   * 〔为什么是字符串数组而不是结构化对象〕
   * WFP 的 filter id 是 u64，但 persistent 规则主要靠
   * `providerKey` / `subLayerKey` 识别。当前只记标识 ——
   * 具体形状等第 31 步的 WFP 实现定型后再收紧。
   */
  wfpRules: readonly string[];
  /** 我们创建的目录（含临时目录根）。 */
  directories: readonly string[];
}

/** marker 的推荐路径（相对 jlcHome）。 */
export const MARKER_RELATIVE_PATH = 'sandbox/installed.json';

// ── ★★ 实际侦察到的状态 ─────────────────────────────

/**
 * 外部侦察到的"现在机器上真有什么"。
 *
 * 〔为什么不在这里查〕
 * `net user` / `NetUserEnum` / `FwpmFilterEnum` 都依赖平台。
 * 本模块只做**比对与判定**。
 */
export interface ObservedState {
  /** 实际存在的账号名。 */
  accounts: readonly string[];
  /** 实际存在的组名。 */
  groups: readonly string[];
  /** 实际存在的 WFP 规则标识。 */
  wfpRules: readonly string[];
  /** 实际存在的目录（只报"是否存在"）。 */
  directoriesExist: readonly { path: string; exists: boolean }[];
}

// ── ★★★ 判定结果 ────────────────────────────────────

export type DoctorSeverity = 'ok' | 'warn' | 'error';

export interface DoctorFinding {
  severity: DoctorSeverity;
  /** 简短的机器可读类别。 */
  kind:
    | 'marker-missing'
    | 'marker-corrupt'
    | 'orphan-account'
    | 'orphan-group'
    | 'orphan-wfp-rule'
    | 'orphan-directory'
    | 'missing-account'
    | 'missing-group'
    | 'missing-directory'
    | 'nothing-installed'
    | 'account-not-hidden'
    /**
     * ★ 第 51 步：采集能力不足 → 结论不完整。
     *
     * 〔为什么单独一个 kind〕
     * 它不是"机器状态的问题"，而是"我们看不清"。
     * 复用别的 kind 会让报告分不清「没问题」与「看不出来」。
     */
    | 'incomplete-observation';
  /** 人话说明。 */
  detail: string;
  /** 涉及的对象名/路径。 */
  subject: string;
}

export interface DoctorResult {
  /** 每个发现。 */
  findings: readonly DoctorFinding[];
  /** 最高严重度。 */
  severity: DoctorSeverity;
  /**
   * 这台机器现在处于什么状态。
   *
   * `not-installed` —— 没有 marker 且没有残留（干净）
   * `installed`     —— marker 与实际一致
   * `orphaned`      —— 有残留但 marker 缺失/不一致（**需要清理**）
   */
  state: 'not-installed' | 'installed' | 'orphaned';
}

// ── ★ 读 marker ──────────────────────────────────────

export type MarkerRead =
  | { kind: 'ok'; marker: SandboxMarker }
  | { kind: 'missing' }
  | { kind: 'corrupt'; reason: string };

/**
 * 读 marker 文件。
 *
 * 〔为什么区分 missing 与 corrupt〕
 * missing 是**正常状态**（没装过）；corrupt 是**异常**（装过但文件坏了）。
 * 混在一起会让"从没装过"报成错误。
 */
export function readMarker(jlcHome: string): MarkerRead {
  /* 用 join 而不是拼字符串 —— Windows 路径分隔符不同 */
  const path = `${jlcHome}/${MARKER_RELATIVE_PATH}`;
  const normalized = path.replace(/\//g, '\\');

  /* 两种分隔符都试（测试里可能用 /） */
  const candidates = existsSync(path) ? [path] : existsSync(normalized) ? [normalized] : [];
  const found = candidates[0];
  if (found === undefined) return { kind: 'missing' };

  let raw: string;
  try {
    raw = readFileSync(found, 'utf8');
  } catch (e) {
    return { kind: 'corrupt', reason: `读不到：${e instanceof Error ? e.message : String(e)}` };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    return { kind: 'corrupt', reason: `不是合法 JSON：${e instanceof Error ? e.message : String(e)}` };
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return { kind: 'corrupt', reason: '不是一个对象' };
  }

  const r = parsed as Record<string, unknown>;
  const version = r['version'];
  const installedAt = r['installedAt'];

  /*
   * 〔为什么 version 与 installedAt 必须存在〕
   * 没有它们就无法判断"这是哪个版本的 marker" ——
   * 而卸载逻辑可能依赖版本差异。
   */
  if (typeof version !== 'number') return { kind: 'corrupt', reason: '缺少 version' };
  if (typeof installedAt !== 'string') return { kind: 'corrupt', reason: '缺少 installedAt' };

  const strArray = (key: string): string[] | null => {
    const v = r[key];
    if (v === undefined) return [];
    if (!Array.isArray(v)) return null;
    if (!v.every((x) => typeof x === 'string')) return null;
    return v as string[];
  };

  const accounts = strArray('accounts');
  const groups = strArray('groups');
  const wfpRules = strArray('wfpRules');
  const directories = strArray('directories');
  if (accounts === null) return { kind: 'corrupt', reason: 'accounts 不是字符串数组' };
  if (groups === null) return { kind: 'corrupt', reason: 'groups 不是字符串数组' };
  if (wfpRules === null) return { kind: 'corrupt', reason: 'wfpRules 不是字符串数组' };
  if (directories === null) return { kind: 'corrupt', reason: 'directories 不是字符串数组' };

  return {
    kind: 'ok',
    marker: { version, installedAt, accounts, groups, wfpRules, directories },
  };
}

// ── ★★★ 比对 ────────────────────────────────────────

/**
 * 比对 marker 与实际状态，产出 doctor 报告。
 *
 * 〔它做什么〕
 * ① 读 marker
 * ② 分三种情形：
 *    · marker 缺失 + 无残留 → `not-installed`（干净）
 *    · marker 缺失 + 有残留 → **`orphaned`**（验收 #32 的核心）
 *    · marker 存在 → 逐项比对，报孤儿与缺失
 *
 * 〔为什么"marker 缺失 + 有残留"要报 error〕
 * 那是**没人知道它存在**的账号/组/规则 —— 最危险的状态。
 */
export function doctor(jlcHome: string, observed: ObservedState): DoctorResult {
  const findings: DoctorFinding[] = [];
  const read = readMarker(jlcHome);

  const hasResidue =
    observed.accounts.length > 0 ||
    observed.groups.length > 0 ||
    observed.wfpRules.length > 0 ||
    observed.directoriesExist.some((d) => d.exists);

  /* ── ① marker 缺失 ── */
  if (read.kind === 'missing') {
    if (!hasResidue) {
      return {
        findings: [
          {
            severity: 'ok',
            kind: 'nothing-installed',
            detail: '没有安装痕迹（marker 不存在且无残留）',
            subject: jlcHome,
          },
        ],
        severity: 'ok',
        state: 'not-installed',
      };
    }

    /*
     * ★★★ 这就是验收 #32：marker 缺失但账号还在。
     * 每一项残留都单独报 —— 让用户知道要清什么。
     */
    for (const a of observed.accounts) {
      findings.push({
        severity: 'error',
        kind: 'orphan-account',
        detail:
          '账号存在但 marker 缺失 —— **没人知道它存在**。这通常是"删了 marker 但没删账号"留下的残留',
        subject: a,
      });
    }
    for (const g of observed.groups) {
      findings.push({
        severity: 'error',
        kind: 'orphan-group',
        detail: '组存在但 marker 缺失 —— 孤儿',
        subject: g,
      });
    }
    for (const w of observed.wfpRules) {
      findings.push({
        severity: 'error',
        kind: 'orphan-wfp-rule',
        detail: 'WFP 规则存在但 marker 缺失 —— 孤儿（网络策略可能仍在生效）',
        subject: w,
      });
    }
    for (const d of observed.directoriesExist) {
      if (d.exists) {
        findings.push({
          severity: 'warn',
          kind: 'orphan-directory',
          detail: '目录存在但 marker 缺失 —— 孤儿',
          subject: d.path,
        });
      }
    }

    /*
     * ★ 修过一次（测试发现的 bug）：
     * 原来这里硬编码 `severity: 'error'` —— 它假设"有残留就一定有账号/组/规则"。
     * 但实际可能**只有目录残留**，那是 warn。
     *
     * 正确判据：severity 取所有 findings 里的最高值。
     */
    const worst: DoctorSeverity = findings.some((f) => f.severity === 'error')
      ? 'error'
      : findings.some((f) => f.severity === 'warn')
        ? 'warn'
        : 'ok';

    return { findings, severity: worst, state: 'orphaned' };
  }

  /* ── ② marker 损坏 ── */
  if (read.kind === 'corrupt') {
    findings.push({
      severity: 'error',
      kind: 'marker-corrupt',
      detail: `marker 存在但读不出：${read.reason} —— 无法判断装了什么，需要人工检查`,
      subject: jlcHome,
    });
    /*
     * 〔为什么仍要报残留〕
     * marker 坏了不代表没装过 —— 残留可能还在。
     */
    for (const a of observed.accounts) {
      findings.push({
        severity: 'error',
        kind: 'orphan-account',
        detail: '账号存在但 marker 损坏 —— 无法确认是否我们建的',
        subject: a,
      });
    }
    return { findings, severity: 'error', state: 'orphaned' };
  }

  /* ── ③ marker 正常：逐项比对 ── */
  const m = read.marker;
  let worst: DoctorSeverity = 'ok';
  const bump = (s: DoctorSeverity): void => {
    if (s === 'error') worst = 'error';
    else if (s === 'warn' && worst === 'ok') worst = 'warn';
  };

  const compare = (
    declared: readonly string[],
    actual: readonly string[],
    orphanKind: 'orphan-account' | 'orphan-group' | 'orphan-wfp-rule',
    missingKind: 'missing-account' | 'missing-group',
    label: string,
  ): void => {
    for (const name of actual) {
      if (!declared.includes(name)) {
        findings.push({
          severity: 'error',
          kind: orphanKind,
          detail: `${label}存在但 marker 里没有 —— 孤儿（不是我们建的，或 marker 被改过）`,
          subject: name,
        });
        bump('error');
      }
    }
    for (const name of declared) {
      if (!actual.includes(name)) {
        findings.push({
          severity: 'error',
          kind: missingKind,
          detail: `marker 说有 ${label}「${name}」但实际不存在 —— 被外部删了`,
          subject: name,
        });
        bump('error');
      }
    }
  };

  compare(m.accounts, observed.accounts, 'orphan-account', 'missing-account', '账号');
  compare(m.groups, observed.groups, 'orphan-group', 'missing-group', '组');

  for (const w of observed.wfpRules) {
    if (!m.wfpRules.includes(w)) {
      findings.push({
        severity: 'error',
        kind: 'orphan-wfp-rule',
        detail: 'WFP 规则存在但 marker 里没有 — 孤儿',
        subject: w,
      });
      bump('error');
    }
  }

  for (const d of m.directories) {
    const seen = observed.directoriesExist.find((x) => x.path === d);
    if (seen !== undefined && !seen.exists) {
      findings.push({
        severity: 'warn',
        kind: 'missing-directory',
        detail: `marker 里有目录「${d}」但实际不存在 —— 被外部删了（可以重建，不致命）`,
        subject: d,
      });
      bump('warn');
    }
  }

  if (findings.length === 0) {
    findings.push({
      severity: 'ok',
      kind: 'nothing-installed',
      detail: `marker 与实际一致：${String(m.accounts.length)} 个账号、${String(m.groups.length)} 个组、${String(m.wfpRules.length)} 条规则`,
      subject: jlcHome,
    });
  }

  return {
    findings,
    severity: worst,
    state: worst === 'ok' ? 'installed' : 'orphaned',
  };
}

// ── ★ 报告 ──────────────────────────────────────────

/**
 * 把 doctor 结果渲染成人话。
 */
export function formatDoctor(r: DoctorResult): string {
  const lines: string[] = [];
  const label: Record<DoctorSeverity, string> = { ok: '✅', warn: '⚠️', error: '❌' };
  lines.push(`状态：${r.state}（最高严重度 ${r.severity}）`);
  for (const f of r.findings) {
    lines.push(`  ${label[f.severity]} [${f.kind}] ${f.subject}`);
    lines.push(`      ${f.detail}`);
  }
  return lines.join('\n');
}

// ── ★ 验收 #35：unelevated 不建账号 ──────────────────

/**
 * 检查"未提权路径不该建账号"（验收 #35）。
 *
 * 〔为什么单独一个函数〕
 * 它不是"比对 marker"，而是"断言一个**不该发生**的事实"。
 *
 * 设计 §16 E3 说不做服务，unelevated 路径**不建账号** ——
 * 所以 marker 的 `accounts` 在 unelevated 安装里应该是空。
 */
export function checkNoAccountsInUnelevated(marker: SandboxMarker): DoctorFinding | null {
  if (marker.accounts.length === 0) return null;
  return {
    severity: 'error',
    kind: 'orphan-account',
    detail:
      `unelevated 路径不该建任何账号（§16 E3），但 marker 里记了 ${String(marker.accounts.length)} 个 —— ` +
      '要么是提权安装留下的，要么是误建',
    subject: marker.accounts.join(', '),
  };
}

// ── ★ 目录是否存在（本地可判，不需要外部侦察） ────────

/**
 * 探一组目录是否存在。
 *
 * 〔为什么这个可以由本模块做〕
 * `existsSync` 是跨平台的 —— 不需要 Win32。
 */
export function probeDirectories(paths: readonly string[]): { path: string; exists: boolean }[] {
  return paths.map((p) => {
    let exists = false;
    try {
      exists = statSync(p).isDirectory();
    } catch {
      exists = false;
    }
    return { path: p, exists };
  });
}
