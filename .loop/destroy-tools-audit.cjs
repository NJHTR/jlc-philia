#!/usr/bin/env node
/** 破坏验证：审批与违规落盘接进工具层（§17 第 16 步）。 */

const { execFileSync } = require('child_process');
const fs = require('fs');

const SRC = 'local/src/tools.ts';
const BAK = '.loop/tools-audit.bak';
const TSC = 'node_modules/typescript/bin/tsc';

function sh(cmd, args) {
  try {
    const out = execFileSync(cmd, args, { encoding: 'utf8', stdio: 'pipe' });
    return { code: 0, out };
  } catch (e) {
    return { code: e.status === undefined ? 1 : e.status, out: (e.stdout || '') + (e.stderr || '') };
  }
}

function buildAndTest() {
  const c = sh('node', [TSC, '-p', 'local/tsconfig.json']);
  if (c.code !== 0) return { compiled: false, failed: [], err: c.out.slice(0, 300) };
  const t = sh('node', ['--test', 'local/dist/test/tools-audit.test.js']);
  const failed = [];
  for (const line of t.out.split('\n')) {
    const m = /^not ok \d+ - (.+)$/.exec(line.trim());
    if (m) failed.push(m[1]);
  }
  return { compiled: true, failed, err: '' };
}

const breaks = [
  {
    name: '① 不记违规（deny 时 sink 为空）',
    from: "    recordPolicyViolation(options, 'tool', `工具 ${name} 被前置闸门拒绝：${decision.reason}`);",
    to: '    void 0;',
  },
  {
    /*
     * 〔为什么用 Date.now() < 0〕
     * `if (false)` 会让 TS 消除分支并把 sink 收窄成 undefined（TS18048）。
     * Date.now() 在编译期不可求值 → 不收窄 → 编译通过，运行时恒假。
     */
    name: '② 审批落盘不记（sink 永远为空）',
    from: '  if (sink !== undefined && audit !== undefined) {',
    to: '  if (sink !== undefined && audit !== undefined && Date.now() < 0) {',
  },
  {
    /*
     * 把所有结局都记成 'allow' —— 类型合法（就是 ApprovalRecord.outcome 的一个值），
     * 但语义错：被拒的也会显示成"批准过"。
     */
    name: '③ 审批 sink 把所有结局都记成 allow',
    from: [
      "        outcome:",
      "          result.kind === 'allow'",
      "            ? 'allow'",
      "            : result.kind === 'deny'",
      "              ? result.code === 'approval-timeout'",
      "                ? 'timeout'",
      "                : result.code === 'approval-unavailable'",
      "                  ? 'unavailable'",
      "                  : 'deny'",
      "              : 'deny',",
    ].join('\n'),
    to: "        outcome: 'allow',",
  },
  {
    name: '④ 不调用 gate（ask 直接放行）',
    from: '    const gateResult = await runApprovalGate(options, def, args, name, decision.reason);',
    to: "    const gateResult = { kind: 'allow', by: 'skip', auto: false } as GateResult;",
  },
  {
    name: '⑤ askUser 抛错时放行（fail-open）',
    from: '    } catch {\n      /* 同上：抛错 = 没响应 → unavailable → deny */\n    }',
    to: "    } catch {\n      userOutcome = { kind: 'allow', by: 'throw-assumed', at: 'x' };\n    }",
  },
  {
    /*
     * 〔为什么改成"覆盖整段路由调用"〕
     * 上一版我只改了变量名，行为没变（后面仍用 routed）→ 那是改名不是破坏。
     *
     * 这一版把整个 routeApproval(...) 调用替换成**常量对象**：
     * 无论风险多高都返回 auto-review —— 正是"AI 批准 AI"。
     * 类型上满足 RouteDecision，编译通过。
     */
    name: '⑥ 高风险也走 auto-review（AI 批准 AI）',
    /*
     * 〔为什么最终用这个手法〕
     * 前面几版都失败：
     *   1. 只改变量名 → 行为没变
     *   2. 常量对象 + as const → TS 收窄成 'auto-review'，别处 === 'user' 报 TS2367
     *   3. 放宽 kind → reviewer 变成联合，别处访问 reviewer.userId 报 TS2339
     *
     * 这一版**不碰类型**：保留 routeApproval 调用，但把传入的 routeInput
     * 强制成"低风险、已授权"——于是它永远路由给 auto-review，
     * 即使真实风险是 high。这正是"AI 批准 AI"。
     */
    from: '  const routed = routeApproval(routeInput, {',
    to: [
      '  void routeInput;',
      '  const forcedLowRisk = {',
      "    action: 'other' as const,",
      '    commandAllowed: true,',
      '  };',
      '  const routed = routeApproval(forcedLowRisk, {',
    ].join('\n'),
  },
  {
    name: '⑦ 审批抛错时让工具失败（审计坏了导致业务停摆）',
    from: '  } catch {\n    /* 审计失败不影响业务 */\n  }\n}',
    to: '  } catch (e) {\n    throw e;\n  }\n}',
  },
  /*
   * 〔删掉的 ⑧〕
   * 移除 audit 检查后，访问 audit.agentId 会抛错 —— 但那次访问在 try/catch 里，
   * 抛错被吞掉，行为不变 → **不可观测**。按诚实原则删掉。
   */
];

console.log('=== 破坏验证：审批与违规落盘接线 ===\n');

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

  if (!original.includes(b.from)) {
    console.log('  ✗ 锚点不匹配 —— 先怀疑脚本');
    console.log('      缺: ' + b.from.trim().slice(0, 70));
    allCaught = false;
    summary.push({ name: b.name, caught: -1 });
    continue;
  }

  const broken = original.replace(b.from, b.to);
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
    for (const f of r.failed.slice(0, 3)) console.log('      ' + f);
    if (r.failed.length > 3) console.log(`      …还有 ${r.failed.length - 3} 条`);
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
