/**
 * 产物检查：配置分层（A45–A49）。
 *
 * 用法：node .loop/fusion/verify-config-layers-artifacts.cjs
 */

const fs = require('fs');
const { execSync } = require('child_process');

const MOD = 'local/src/config-layers.ts';
const FSX = 'local/src/fsx.ts';
const TEST = 'local/test/config-layers.test.ts';
const BREAK = '.loop/fusion/break-config-layers.cjs';

let problems = 0;
const check = (ok, label, detail) => {
  console.log((ok ? 'PASS ' : 'FAIL ') + label + (detail ? '  ' + detail : ''));
  if (!ok) problems++;
};

console.log('=== 产物检查：配置分层 ===\n');

check(fs.existsSync(MOD), '1. 分层模块存在', MOD);
check(fs.existsSync(TEST), '2. 分层测试存在', TEST);
check(fs.existsSync(BREAK), '3. 破坏验证脚本存在', BREAK);

const mod = fs.readFileSync(MOD, 'utf8');
const fsx = fs.readFileSync(FSX, 'utf8');
const test = fs.readFileSync(TEST, 'utf8');

/* 核心类型 */
const TYPES = ['LayerKind', 'ConfigLayer', 'TracedValue', 'UnknownField', 'ResolvedConfig'];
const missing = TYPES.filter((t) => !mod.includes(t));
check(missing.length === 0, '4. 五个核心类型都在', missing.length ? '缺: ' + missing.join(',') : '5/5');

/* 三种层性质 */
check(/LayerKind = 'default' \| 'preference' \| 'requirement'/.test(mod), '5. 三种层性质（default/preference/requirement）');

/* ★ A46 权力表 */
check(/const RANK: Record<LayerKind, number> = \{ default: 0, preference: 1, requirement: 2 \}/.test(mod),
  '6. 权力表：default < preference < requirement');
check(/RANK\[layer\.kind\] < RANK\[prev\.kind\]/.test(mod), '7. 低权力不能覆盖高权力（A46 核心）');
check(/overridden\.push/.test(mod), '8. 被否决的偏好值被记录');

/* ★ 不排序（避免 overridden 永远为空） */
check(!/rank\[a\.l\.kind\] - rank\[b\.l\.kind\]/.test(mod), '9. 没有按 kind 重排（否则 overridden 永远为空）');

/* 溯源 */
check(/export function tracePath/.test(mod), '10. tracePath 已导出');
check(/traced\.set\(path, \{/.test(mod), '11. 记溯源');

/* ★ A48 严格校验 */
check(/export const KNOWN_PATHS/.test(mod), '12. KNOWN_PATHS 已导出');
check(/export function findUnknownFields/.test(mod), '13. findUnknownFields 已导出');
check(/export function assertStrict/.test(mod), '14. assertStrict 已导出');
check(/拼写错误/.test(mod), '15. 错误消息说明是拼写错误');

/* ★ A47 hooks 冲突 */
check(/export function findHookConflicts/.test(mod), '16. findHookConflicts 已导出');
check(/prev\.layer !== layer\.name/.test(mod), '17. 只在跨层时算冲突');
check(/fail closed|failing closed/i.test(mod), '18. 说明 fail closed 语义');

/* ★ A49 原子写 */
check(/export async function writeFileAtomic/.test(fsx), '19. 复用既有 writeFileAtomic（A49）');
check(/mkdir\(dirname\(filePath\), \{ recursive: true \}\)/.test(fsx), '20. 原子写会自动建父目录');

/* 无污染 */
const junk = /TODO|FIXME|XXX|HACK/.exec(mod);
check(junk === null, '21. 无污染标记', junk ? '发现: ' + junk[0] : '');

/* 源码依据（完整格式） */
check(/codex:codex-rs\/core\/src\/config\/mod\.rs:1/.test(mod), '22. 引用 codex ConfigLayerStack');
check(/codex:codex-rs\/config\/src\/config_requirements\.rs:1/.test(mod), '23. 引用 codex 需求层');
check(/codex:codex-rs\/config\/src\/requirements_layers\/stack\.rs:1/.test(mod), '24. 引用 codex hooks fail closed');
check(/codex:codex-rs\/config\/src\/strict_config\.rs:1/.test(mod), '25. 引用 codex 严格校验');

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
check(fail === 0, '26. 测试全过', 'pass=' + pass + ' fail=' + fail);
check(pass >= 2051, '27. 测试数不少于预期', 'pass=' + pass);

/* 关键分支有测试 */
const BRANCHES = ['需求层', '否决', '未知字段', '冲突', '溯源', '原子写', '深合并'];
const missingBranches = BRANCHES.filter((b) => !test.includes(b));
check(missingBranches.length === 0, '28. 测试覆盖关键分支', missingBranches.length ? '缺: ' + missingBranches.join(',') : BRANCHES.length + '/7');

/* I32 已答复 */
check(/I32 答复/.test(test), '29. I32（写入是否原子）已答复：复用 writeFileAtomic');

console.log('\n=== 汇总 ===');
console.log(problems === 0 ? 'ARTIFACT-CHECK OK' : 'ARTIFACT-CHECK FAILED: ' + problems + ' 项');
process.exit(problems === 0 ? 0 : 1);
