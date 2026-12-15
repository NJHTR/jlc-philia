/**
 * 产物检查：钩子注册表（A23 / A24）。
 *
 * 检查交付物是否真的成形：
 *   ① 文件存在
 *   ② 五种事件都在
 *   ③ 关键类型导出
 *   ④ 注册表被用于真实路径（非孤儿）
 *   ⑤ hook-context 段在 KIND_ORDER 且位置正确
 *   ⑥ hookContextsToSegments 真的产出段
 *   ⑦ 无污染标记
 *   ⑧ 引用源码依据
 *   ⑨ 测试数量与全绿
 *   ⑩ 关键分支都有测试
 *   ⑪ 向后兼容：旧 hooks[] 仍生效
 *
 * 用法：node .loop/fusion/verify-hook-registry-artifacts.cjs
 */

const fs = require('fs');
const { execSync } = require('child_process');

const REG = 'local/src/hook-registry.ts';
const ASM = 'local/src/assemble.ts';
const PIPE = 'local/src/tool-pipeline.ts';
const TEST = 'local/test/hook-registry.test.ts';
const BREAK = '.loop/fusion/break-hook-registry.cjs';

let problems = 0;
const check = (ok, label, detail) => {
  console.log((ok ? 'PASS ' : 'FAIL ') + label + (detail ? '  ' + detail : ''));
  if (!ok) problems++;
};

console.log('=== 产物检查：钩子注册表 ===\n');

check(fs.existsSync(REG), '1. 注册表模块存在', REG);
check(fs.existsSync(TEST), '2. 注册表测试存在', TEST);
check(fs.existsSync(BREAK), '3. 破坏验证脚本存在', BREAK);

const reg = fs.readFileSync(REG, 'utf8');
const asm = fs.readFileSync(ASM, 'utf8');
const pipe = fs.readFileSync(PIPE, 'utf8');
const test = fs.readFileSync(TEST, 'utf8');

/* ② 五种事件 */
const EVENTS = ['PreToolUse', 'PostToolUse', 'SessionStart', 'UserPromptSubmit', 'PreCompact'];
const missingEvents = EVENTS.filter((e) => !reg.includes("'" + e + "'"));
check(missingEvents.length === 0, '4. 五种事件都在', missingEvents.length ? '缺: ' + missingEvents.join(',') : '5/5');

/* ③ 关键类型 */
const TYPES = ['HookEvent', 'HookRequest', 'HookRegistration', 'HookRunRecord', 'HookResult', 'HookRegistry'];
const missingTypes = TYPES.filter((t) => !reg.includes(t));
check(missingTypes.length === 0, '5. 六个核心类型都在', missingTypes.length ? '缺: ' + missingTypes.join(',') : '6/6');

/* ④ 注册表被真实使用 */
const usedInPipe = pipe.includes("from './hook-registry.js'") && pipe.includes('HookRegistry');
check(usedInPipe, '6. ToolPipeline 真的用注册表（非孤儿）');

/* ⑤ hook-context 在 KIND_ORDER 且位置正确 */
const idxHook = asm.indexOf("'hook-context'");
const idxTrigger = asm.indexOf("'trigger'");
const idxRecent = asm.indexOf("'recent'");
check(idxHook > 0, '7. hook-context 在 KIND_ORDER 里');
check(idxHook > idxTrigger && idxHook < idxRecent, '8. hook-context 位置正确（trigger 之后 recent 之前）');

/* ⑥ 转换函数真的产出段 */
check(/export function hookContextsToSegments/.test(asm), '9. hookContextsToSegments 已导出');
check(/kind: 'hook-context'/.test(asm), '10. 转换函数真的产出 hook-context 段');
check(/priority: 'Commentary'/.test(asm), '11. 用 Commentary 优先级（不是 Required）');

/* ⑦ 无污染标记 */
const junk = /TODO|FIXME|XXX|HACK/.exec(reg);
check(junk === null, '12. 无污染标记', junk ? '发现: ' + junk[0] : '');

/* ⑧ 源码依据 */
check(/codex:codex-rs\/hooks\/src\/registry\.rs:1/.test(reg), '13. 引用 codex hooks registry.rs');
check(/codex:codex-rs\/hooks\/src\/events\/pre_tool_use\.rs:43/.test(reg), '14. 引用 codex Outcome 三字段');
check(/codex:codex-rs\/core\/src\/context\/hook_additional_context\.rs:1/.test(asm), '15. 引用 codex hook_additional_context.rs');

/* ⑨ 测试全绿 */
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
check(fail === 0, '16. 测试全过', 'pass=' + pass + ' fail=' + fail);
check(pass >= 1917, '17. 测试数不少于预期', 'pass=' + pass);

/* ⑩ 关键分支有测试 */
const BRANCHES = ['短路', 'matcher', '抛异常', 'skipped', 'additionalContexts', 'hook-context', '注销', 'ask'];
const missingBranches = BRANCHES.filter((b) => !test.includes(b));
check(missingBranches.length === 0, '18. 测试覆盖关键分支', missingBranches.length ? '缺: ' + missingBranches.join(',') : BRANCHES.length + '/8');

/* ⑪ 向后兼容 */
check(/hooks\?: readonly ToolHook\[\]/.test(pipe), '19. 旧 hooks[] 选项仍在（向后兼容）');
check(/adaptToolHook/.test(pipe), '20. 旧写法被适配进注册表');

console.log('\n=== 汇总 ===');
console.log(problems === 0 ? 'ARTIFACT-CHECK OK' : 'ARTIFACT-CHECK FAILED: ' + problems + ' 项');
process.exit(problems === 0 ? 0 : 1);
