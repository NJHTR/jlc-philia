/**
 * doctor 的端到端装配（§17 第 51 步）。
 *
 * ══════════════════════════════════════════════════
 * 它把三块接起来
 * ══════════════════════════════════════════════════
 *
 * ```text
 * sandbox-recon（采集真实数据）  →  sandbox-recon（归属筛选）
 *                                          ↓
 * sandbox-doctor（marker 比对 + 孤儿判定）
 * ```
 *
 * ══════════════════════════════════════════════════
 * ★★★ 「双保险」是什么意思（这条要写清楚）
 * ══════════════════════════════════════════════════
 *
 * 判断一个账号是不是"我们的"，有**两个独立依据**：
 *
 * | 依据 | 强度 | 什么时候失效 |
 * |---|---|---|
 * | **marker**（我们记的清单） | 强 | marker 丢了就没了 |
 * | **专有前缀** `JlcSandbox` | 弱 | 有人手工建同名账号会误判 |
 *
 * **只靠 marker** —— marker 丢了就检不出孤儿（而那正是孤儿场景）。
 * **只靠前缀** —— 会误判同名账号。
 *
 * **所以两者都要**：
 *   · marker 里有 → 确定是我们的
 *   · marker 没有但前缀命中 → **疑似**（报 warn 而不是 error）
 *
 * **〔为什么不把"疑似"直接报 error〕**
 * 前缀命中不等于归属证明。若报 error，用户可能删掉别人的东西 ——
 * 那比漏报更糟（§61 的 Codex 陷阱）。
 *
 * ══════════════════════════════════════════════════
 * ★★ 采集不完整时必须说
 * ══════════════════════════════════════════════════
 *
 * 若 `recon` 采集失败（如 WFP 查不到），doctor 的结论就**不完整**。
 * 那必须变成一条 `warn` ——
 * **否则「没发现孤儿」会被理解成「确实没有」。**
 */

import { doctor, formatDoctor, probeDirectories, readMarker, type DoctorResult } from './sandbox-doctor.js';
import { parseRecon, reconLimitations, toObservedState, type ReconResult } from './sandbox-recon.js';

// ── ★ 装配选项 ──────────────────────────────────────

export interface RunDoctorOptions {
  /** jlcHome（marker 与目录都在它下面）。 */
  jlcHome: string;
  /**
   * `--recon` 的原始 NDJSON 输出。
   *
   * 〔为什么传字符串而不是 ReconResult〕
   * 装配层负责「解析 + 归属筛选 + 比对」整条链 ——
   * 若调用方先解析，那这条链就分散在两处了。
   */
  reconNdjson: string;
  /**
   * 要检查是否存在的目录。
   *
   * 〔为什么由调用方给〕
   * marker 里的 `directories` 是"我们打算建的"；
   * 调用方可能还想检查别的目录（如临时目录根）。
   */
  extraDirectories?: readonly string[];
}

// ── ★★★ 装配结果 ────────────────────────────────────

export interface RunDoctorResult extends DoctorResult {
  /**
   * 采集能力的限制。
   *
   * 〔为什么不并进 findings〕
   * findings 是"机器状态的问题"；limitations 是"我们看不清"的问题。
   * 混在一起会让用户分不清"没问题"与"看不出来"。
   */
  limitations: readonly string[];
  /** 解析后的侦察结果（诊断用）。 */
  recon: ReconResult;
}

/**
 * 跑一次完整的 doctor。
 *
 * 〔它做什么〕
 * ① 解析 `--recon` 输出
 * ② 按**专有前缀**筛出可能是我们的账号/组
 * ③ 读 marker，得到**确定的**清单
 * ④ 探测目录
 * ⑤ 调 `doctor()` 比对
 * ⑥ 把采集限制变成 warn
 */
export function runDoctor(opts: RunDoctorOptions): RunDoctorResult {
  /* ── ① 解析 ── */
  const recon = parseRecon(opts.reconNdjson);

  /* ── ② 前缀筛选（可能是我们的） ── */
  const prefixMatched = toObservedState(recon, []);

  /* ── ③ marker（确定是我们的） ── */
  const markerRead = readMarker(opts.jlcHome);
  const declared = markerRead.kind === 'ok' ? markerRead.marker : null;

  /* ── ④ 目录 ── */
  const dirsToCheck = [
    ...(declared?.directories ?? []),
    ...(opts.extraDirectories ?? []),
  ];
  const directoriesExist = probeDirectories(dirsToCheck);

  /* ── ⑤ 调 doctor ── */
  /*
   * 〔为什么把 marker 里的账号/组**并进** observed〕
   * doctor 的逻辑是「marker 说有什么 vs 实际有什么」。
   * 若 observed 只含前缀命中的，那 marker 里的账号会被报成 missing ——
   * 即使它实际存在（只是前缀不匹配，如未来改名）。
   *
   * 所以 observed = 前缀命中 ∪ marker 声明。
   * **这样 marker 里的账号总能与自身匹配上，不会误报 missing。**
   */
  /*
   * ★★★ 修过一次（测试发现的 bug）。
   *
   * 〔错的写法〕observed = prefixMatched ∪ declared
   * 后果：marker 说有个账号、实际没有，我们把它并进 observed，
   * 于是 doctor 看到两边都有 → 匹配 → **missing 永远检不出来**。
   * 那等于把缺失检测整个废掉。
   *
   * 〔正确的写法〕observed 必须是「**实际存在的**」。
   * marker 声明的名字**只有在全量实际列表里出现时**才加进 observed。
   * 这样「marker 有但实际没有」仍能检出。
   */
  const actualAccounts = new Set(recon.accounts ?? []);
  const actualGroups = new Set(recon.groups ?? []);

  const keepExisting = (declaredNames: readonly string[], actual: Set<string>): string[] =>
    declaredNames.filter((n) => actual.has(n));

  const observed = {
    accounts: unique([
      ...prefixMatched.accounts,
      ...keepExisting(declared?.accounts ?? [], actualAccounts),
    ]),
    groups: unique([
      ...prefixMatched.groups,
      ...keepExisting(declared?.groups ?? [], actualGroups),
    ]),
    wfpRules: unique([...prefixMatched.wfpRules, ...(declared?.wfpRules ?? [])]),
    directoriesExist,
  };

  const base = doctor(opts.jlcHome, observed);

  /* ── ⑥ 采集限制 → warn ── */
  const limitations = reconLimitations(recon);
  const findings = [...base.findings];
  let severity = base.severity;

  for (const lim of limitations) {
    findings.push({
      severity: 'warn',
      kind: 'incomplete-observation',
      detail: `**结论不完整**：${lim}`,
      subject: 'recon',
    });
    if (severity === 'ok') severity = 'warn';
  }

  return {
    findings,
    severity,
    state: base.state,
    limitations,
    recon,
  };
}

/** 去重但保持顺序。 */
function unique(xs: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const x of xs) {
    if (seen.has(x)) continue;
    seen.add(x);
    out.push(x);
  }
  return out;
}

// ── ★ 报告 ──────────────────────────────────────────

/**
 * 把装配结果渲染成人话。
 *
 * 〔为什么单独一个函数而不是复用 formatDoctor〕
 * 要额外渲染 `limitations` 段 —— 那是装配层才知道的信息。
 */
export function formatRunDoctor(r: RunDoctorResult): string {
  const lines = [formatDoctor(r)];
  if (r.limitations.length > 0) {
    lines.push('');
    lines.push('采集限制（结论因此不完整）：');
    for (const lim of r.limitations) lines.push(`  ⚠️ ${lim}`);
  }
  return lines.join('\n');
}

// ── ★★ 一个必须说清的语义 ───────────────────────────

/**
 * 判断 doctor 的结论是否**可信**。
 *
 * 〔为什么单独一个函数〕
 * `severity === 'ok'` 不等于"结论可信" ——
 * 若采集不完整，"没发现孤儿"可能只是"没看见"。
 *
 * **调用方想展示"一切正常"之前必须先问这个。**
 */
export function isConclusionTrustworthy(r: RunDoctorResult): boolean {
  /*
   * 〔只有两种情况可信〕
   *   ① 没有采集限制
   *   ② **确实发现了实质问题**（那时"有问题"这个结论不依赖完整性）
   *
   * ★★★ 修过一次（测试发现的 bug）：
   * 原来写 `return r.severity !== 'ok'` —— 但"采集不完整"自己就是一条 warn，
   * 它会把 severity 拉高，于是恰好满足"发现了真问题"→ 返回 true。
   * 而那时**恰恰是结论最不可信的情况**。
   *
   * 正确判据：要看有没有**实质发现**，而 incomplete-observation 不算。
   */
  if (r.limitations.length === 0) return true;
  return r.findings.some((f) => f.kind !== 'incomplete-observation' && f.severity !== 'ok');
}
