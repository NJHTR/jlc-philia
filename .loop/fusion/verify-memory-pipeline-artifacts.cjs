/**
 * 产物检查：记忆管道（A28–A33）。
 *
 * 用法：node .loop/fusion/verify-memory-pipeline-artifacts.cjs
 */

const fs = require('fs');
const { execSync } = require('child_process');

const MOD = 'local/src/memory-pipeline.ts';
const LEDGER = 'local/src/memory-ledger.ts';
const TEST = 'local/test/memory-pipeline.test.ts';
const BREAK = '.loop/fusion/break-memory-pipeline.cjs';

let problems = 0;
const check = (ok, label, detail) => {
  console.log((ok ? 'PASS ' : 'FAIL ') + label + (detail ? '  ' + detail : ''));
  if (!ok) problems++;
};

console.log('=== 产物检查：记忆管道 ===\n');

check(fs.existsSync(MOD), '1. 管道模块存在', MOD);
check(fs.existsSync(TEST), '2. 管道测试存在', TEST);
check(fs.existsSync(BREAK), '3. 破坏验证脚本存在', BREAK);

const mod = fs.readFileSync(MOD, 'utf8');
const ledger = fs.readFileSync(LEDGER, 'utf8');
const test = fs.readFileSync(TEST, 'utf8');

/* ★ A31 脱敏 */
check(/export interface RedactionRule/.test(mod), '4. RedactionRule 已导出');
check(/export const DEFAULT_REDACTION_RULES/.test(mod), '5. 默认规则集已导出');
check(/export function redact/.test(mod), '6. redact 已导出');
const RULE_COUNT = (mod.match(/name: '[a-z-]+',\s*\n\s*pattern:/g) || []).length;
check(RULE_COUNT >= 5, '7. 默认规则不少于 5 条', String(RULE_COUNT));

/* ★ A28 两阶段 */
check(/export function stageOne/.test(mod), '8. stageOne 已导出（A28 阶段一）');
check(/export interface StageOneOutput/.test(mod), '9. StageOneOutput 已导出');
check(/脱敏在这一阶段/.test(mod), '10. 说明脱敏为何在阶段一');

/* ★ A30 溯源：如实说明既有已具备 */
check(/MemoryProvenance/.test(mod), '11. 引用既有 MemoryProvenance（A30）');
check(/溯源基础已具备/.test(mod), '12. 如实说明 A30 已具备（不假装新做）');
check(/provenance/.test(ledger), '13. 既有 ledger 确实有 provenance 字段');

/* ★ A33 产物校验 */
check(/export function validateConsolidation/.test(mod), '14. validateConsolidation 已导出');
check(/export interface ConsolidationViolation/.test(mod), '15. ConsolidationViolation 已导出');
const RULES = ['empty-text', 'missing-provenance', 'invalid-time', 'confidence-out-of-range'];
const missingRules = RULES.filter((r) => !mod.includes(r));
check(missingRules.length === 0, '16. 四条校验规则齐全', missingRules.length ? '缺: ' + missingRules.join(',') : '4/4');

/* ★ A29 巩固锁 */
check(/export class ConsolidationLock/.test(mod), '17. ConsolidationLock 已导出');
check(/tryAcquire/.test(mod) && /release/.test(mod), '18. 锁有拿/放');
check(/finally/.test(mod), '19. 用 finally 保证释放（RAII 语义）');

/* 不破坏既有模块：只 import type */
const imports = mod.match(/^import .*$/gm) ?? [];
const implImports = imports.filter((l) => l.includes('memory-') && !l.startsWith('import type'));
check(implImports.length === 0, '20. 只 import type（不耦合既有实现）',
  implImports.length ? '违规: ' + implImports.join('; ') : '');
check(/不重写/.test(mod), '21. 注释说明本轮不重写既有模块');

/* 称职：不调模型（纯函数） */
check(!/chatComplete|fetch\(/.test(mod), '22. 阶段一是纯函数（不调模型/不发网络）');
check(/纯函数/.test(mod), '23. 注释说明为何保持纯函数');

/* 无污染 */
const junk = /TODO|FIXME|XXX|HACK/.exec(mod);
check(junk === null, '24. 无污染标记', junk ? '发现: ' + junk[0] : '');

/* 源码依据（完整格式） */
check(/codex:codex-rs\/memories\/write\/src\/phase1\.rs:1/.test(mod), '25. 引用 codex phase1.rs（阶段一）');
check(/codex:codex-rs\/memories\/write\/src\/phase2\.rs:1/.test(mod), '26. 引用 codex phase2.rs（阶段二）');
check(/codex:codex-rs\/memories\/read\/src\/citations\.rs:1/.test(mod), '27. 引用 codex citations.rs（溯源）');
check(/sanitize_response_item_for_memories/.test(mod), '28. 引用 codex 的脱敏函数名');
check(/validate_consolidation_artifacts_for_version/.test(mod), '29. 引用 codex 的产物校验');

/* 测试全绿 */
let pass = -1, fail = -1;
try {
  const out = execSync('npm run local:test', { cwd: process.cwd(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  pass = Number((/# pass (\d+)/.exec(out) || [])[1]);
  fail = Number((/# fail (\d+)/.exec(out) || [])[1]);
} catch (e) {
  const out = String(e.stdout || '') + String(e.stderr || '');
  pass = Number((/# pass (\d+)/.exec(out) || [])[1]);
  fail = Number((/# fail (\d+)/.exec(out) || [])[1]);
}
check(fail === 0, '30. 测试全过', 'pass=' + pass + ' fail=' + fail);
check(pass >= 2144, '31. 测试数不少于预期', 'pass=' + pass);

/* 关键分支有测试 */
const BRANCHES = ['脱敏', 'PROCEDURAL', '来源', '置信度', '持有', '释放', '一致'];
const missingBranches = BRANCHES.filter((b) => !test.includes(b));
check(missingBranches.length === 0, '32. 测试覆盖关键分支', missingBranches.length ? '缺: ' + missingBranches.join(',') : BRANCHES.length + '/7');

/* 备份机制 */
check(/BACKUP/.test(fs.readFileSync(BREAK, 'utf8')), '33. 破坏验证有自愈备份');

/* 既有 6 个模块未被改动 */
const memModules = ['memory-ledger', 'memory-extract', 'memory-consolidate', 'memory-decay', 'memory-sleep', 'memory-extract-run'];
let totalLines = 0;
for (const m of memModules) {
  const f = `local/src/${m}.ts`;
  if (fs.existsSync(f)) totalLines += fs.readFileSync(f, 'utf8').split('\n').length;
}
check(totalLines > 2000, '34. 既有 memory 模块仍在（未重写）', totalLines + ' 行');

console.log('\n=== 汇总 ===');
console.log(problems === 0 ? 'ARTIFACT-CHECK OK' : 'ARTIFACT-CHECK FAILED: ' + problems + ' 项');
process.exit(problems === 0 ? 0 : 1);
