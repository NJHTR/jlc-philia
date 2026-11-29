#!/usr/bin/env node
/**
 * 破坏验证：审批（§17 第 9 步，验收 9）。
 *
 * 遵守教训：每条破坏后立刻还原；破坏必须编译；
 * 不用 `if (false)`（会改变类型推断）。
 */

const { execFileSync } = require('child_process');
const fs = require('fs');

const SRC = 'local/src/approval.ts';
const BAK = '.loop/approval.bak';
const TSC = 'node_modules/typescript/bin/tsc';

function sh(cmd, args) {
  try {
    const out = execFileSync(cmd, args, { encoding: 'utf8', stdio: 'pipe' });
    return { code: 0, out };
  } catch (e) {
    return { code: e.status ?? 1, out: (e.stdout || '') + (e.stderr || '') };
  }
}

function buildAndTest() {
  const c = sh('node', [TSC, '-p', 'local/tsconfig.json']);
  if (c.code !== 0) return { compiled: false, failed: [], err: c.out.slice(0, 300) };
  const t = sh('node', ['--test', 'local/dist/test/approval.test.js']);
  const failed = [];
  for (const line of t.out.split('\n')) {
    const m = /^not ok \d+ - (.+)$/.exec(line.trim());
    if (m) failed.push(m[1]);
  }
  return { compiled: true, failed, err: '' };
}

const breaks = [
  {
    name: '① timeout 被当成放行（fail-closed 失效）',
    from: `    case 'timeout':
      return {
        kind: 'deny',
        code: 'approval-timeout',
        reason: denialReason(cfg.userOutcome),
      };`,
    to: `    case 'timeout':
      return { kind: 'allow', by: 'timeout-assumed', auto: false };`,
  },
  {
    name: '② unavailable 被当成放行',
    from: `    case 'unavailable':
      return {
        kind: 'deny',
        code: 'approval-unavailable',
        reason: denialReason(cfg.userOutcome),
      };`,
    to: `    case 'unavailable':
      return { kind: 'allow', by: 'unavailable-assumed', auto: false };`,
  },
  {
    name: '③ 人没给结局时放行（"没人管"=允许）',
    from: `  if (cfg.userOutcome === undefined) {
    return {
      kind: 'deny',
      code: 'approval-unavailable',
      reason: '审批通道不可用（人没有给出结局）—— 按拒绝处理，重试无效',
    };
  }`,
    to: `  if (cfg.userOutcome === undefined) {
    return { kind: 'allow', by: 'nobody', auto: false };
  }`,
  },
  {
    name: '④ isApproved 把 timeout 也算批准',
    from: "  return outcome.kind === 'allow';",
    to: "  return outcome.kind !== 'deny';",
  },
  {
    /*
     * 〔为什么换成 risk === 'low'〕
     * 原来写 'impossible' → TS2367（类型无交集）→ 编译失败。
     * 那说明类型够严，但破坏必须能编译。
     *
     * 改成 'low'：类型合法，但语义反了 ——
     * 高风险不再被拦，低风险反而被拦。tests 会挂。
     */
    name: '⑤ 越权校验的条件反了（守 low 而不守 high）',
    from: "  if (risk === 'high' && verdict.kind === 'allow') {",
    to: "  if (risk === 'low' && verdict.kind === 'allow') {",
  },
  {
    /*
     * 〔为什么这样改〕
     * 原来用 'never-happens' → TS2367 编译失败。
     * 改法：**保留 high 判断，但把路由目标换成 auto-review** ——
     * 这正是"AI 批准 AI"的错误，类型完全合法。
     *
     * 〔注意〕若没有配 autoReviewerAgentId，cfg 里就没这个字段，
     * 直接写对象会类型不匹配。所以用可选链 + 回退。
     */
    name: '⑥ 高风险也路由给 auto-review（AI 批准 AI）',
    from: `  if (risk === 'high') {
    return {
      reviewer: { kind: 'user', userId: cfg.userId },
      risk,
      reason,
    };
  }`,
    to: `  if (risk === 'high') {
    return {
      reviewer: {
        kind: 'auto-review',
        agentId: cfg.autoReviewerAgentId ?? cfg.userId,
      },
      risk,
      reason,
    };
  }`,
  },
  {
    name: '⑦ 升权不再算高风险',
    from: `  if (input.needsEscalation === true) {
    return { risk: 'high', reason: '需要升权' };
  }`,
    to: `  if (input.needsEscalation === true && input.targetMode === 'never') {
    return { risk: 'high', reason: '需要升权' };
  }`,
  },
  {
    name: '⑧ 越权时返回 allow（实现出错却顺手放行）',
    from: `    return { kind: 'unavailable', why: violation };`,
    to: `    return { kind: 'allow', by: 'violated', at: ctx.at };`,
  },
  {
    name: '⑨ escalate 直接产生 allow 结局（不转给人）',
    from: `  // escalate → 给人，这一层不产生结局
  return null;`,
    to: `  return { kind: 'allow', by: 'escalated', at: ctx.at };`,
  },
  {
    name: '⑩ 审批 sink 不记录被拒的',
    from: `  record(entry: Omit<ApprovalRecord, 'seq'>): void {
    this.entries.push({ seq: this.nextSeq, ...entry });
    this.nextSeq += 1;
  }`,
    to: `  record(entry: Omit<ApprovalRecord, 'seq'>): void {
    if (entry.outcome !== 'allow') return;
    this.entries.push({ seq: this.nextSeq, ...entry });
    this.nextSeq += 1;
  }`,
  },
];

console.log('=== 破坏验证：审批 ===\n');

fs.copyFileSync(SRC, BAK);
const base = buildAndTest();
if (!base.compiled) {
  console.log('基线编译失败：' + base.err);
  fs.unlinkSync(BAK);
  process.exit(1);
}
console.log(`基线：${base.failed.length} 条失败（期望 0）`);
if (base.failed.length !== 0) {
  for (const f of base.failed) console.log('  ' + f);
  fs.copyFileSync(BAK, SRC);
  fs.unlinkSync(BAK);
  process.exit(1);
}

let allCaught = true;
const summary = [];

for (const b of breaks) {
  const original = fs.readFileSync(BAK, 'utf8');
  console.log(`\n${b.name}`);

  const edits = b.edits || [{ from: b.from, to: b.to }];
  const missing = edits.filter((e) => !original.includes(e.from));
  if (missing.length > 0) {
    console.log('  ✗ 锚点不匹配 —— 先怀疑脚本');
    for (const m of missing) console.log('      缺: ' + m.from.trim().slice(0, 60));
    allCaught = false;
    summary.push({ name: b.name, caught: -1 });
    continue;
  }

  let broken = original;
  for (const e of edits) broken = broken.replace(e.from, e.to);
  if (broken === original) {
    console.log('  ✗ 破坏后文本未变 —— 破坏无效');
    allCaught = false;
    summary.push({ name: b.name, caught: -1 });
    continue;
  }

  let r = { compiled: false, failed: [], err: '' };
  try {
    fs.writeFileSync(SRC, broken, 'utf8');
    r = buildAndTest();
  } finally {
    fs.writeFileSync(SRC, original, 'utf8');
  }

  if (!r.compiled) {
    console.log('  ✗ 破坏后编译失败 —— 破坏无效');
    console.log('      ' + r.err.split('\n')[0]);
    allCaught = false;
    summary.push({ name: b.name, caught: -1 });
  } else if (r.failed.length === 0) {
    console.log('  ✗ 测试仍全过 —— 没抓到回归');
    allCaught = false;
    summary.push({ name: b.name, caught: 0 });
  } else {
    console.log(`  ✓ 抓到 ${r.failed.length} 条：`);
    for (const f of r.failed.slice(0, 4)) console.log('      ' + f);
    if (r.failed.length > 4) console.log(`      …还有 ${r.failed.length - 4} 条`);
    summary.push({ name: b.name, caught: r.failed.length });
  }
}

fs.unlinkSync(BAK);
const restored = buildAndTest();
console.log(`\n还原后：编译=${restored.compiled} 失败=${restored.failed.length}（期望 0）`);

console.log('\n================ 汇总 ================');
for (const s of summary) {
  console.log(`${s.caught > 0 ? '✓' : '✗'} ${String(s.caught).padStart(2)} 条  ${s.name}`);
}

const ok = allCaught && restored.compiled && restored.failed.length === 0;
console.log(`\n${ok ? '破坏验证通过（每条都被抓到，且已还原干净）' : '破坏验证未通过'}`);
process.exit(ok ? 0 : 1);
