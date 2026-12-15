/**
 * 产物检查：上下文片段（A13 / A14）。
 *
 * 用法：node .loop/fusion/verify-fragment-artifacts.cjs
 */

const fs = require('fs');
const { execSync } = require('child_process');

const FRAG = 'local/src/fragment.ts';
const ASM = 'local/src/assemble.ts';
const TEST = 'local/test/fragment.test.ts';
const BREAK = '.loop/fusion/break-fragment.cjs';

let problems = 0;
const check = (ok, label, detail) => {
  console.log((ok ? 'PASS ' : 'FAIL ') + label + (detail ? '  ' + detail : ''));
  if (!ok) problems++;
};

console.log('=== 产物检查：上下文片段 ===\n');

check(fs.existsSync(FRAG), '1. 片段模块存在', FRAG);
check(fs.existsSync(TEST), '2. 片段测试存在', TEST);
check(fs.existsSync(BREAK), '3. 破坏验证脚本存在', BREAK);

const frag = fs.readFileSync(FRAG, 'utf8');
const asm = fs.readFileSync(ASM, 'utf8');
const test = fs.readFileSync(TEST, 'utf8');

/* 片段契约 */
check(/export interface ContextFragment/.test(frag), '4. ContextFragment 契约已导出');
check(/readonly order: number/.test(frag), '5. 片段自带 order（自描述顺序）');
check(/render\(\): string/.test(frag), '6. 片段有 render 方法');

/* ★ A13 核心：装配器不再依赖 KIND_ORDER 排序 */
check(/a\.order \?\? KIND_ORDER\.indexOf/.test(asm), '7. 装配器优先用 order');
check(!/return KIND_ORDER\.indexOf\(a\.kind\) - KIND_ORDER\.indexOf\(b\.kind\);/.test(asm),
  '8. 旧的纯 kind 排序已不存在（A13 生效）');
check(/order\?: number/.test(asm), '9. Segment 加了可选 order');

/* ★ A14 指令分层 */
const LAYERS = ['base', 'developer', 'user'];
const missingLayers = LAYERS.filter((l) => !frag.includes("'" + l + "'"));
check(missingLayers.length === 0, '10. 指令三层齐全', missingLayers.length ? '缺: ' + missingLayers.join(',') : '3/3');
check(/export function instructionOrder/.test(frag), '11. instructionOrder 已导出');
check(/export function instructionFragment/.test(frag), '12. instructionFragment 已导出');
check(/export function instructionFragments/.test(frag), '13. instructionFragments 已导出');

/* 指令是 Required */
check(/retention: \{ kind: 'Required' \}/.test(frag), '14. 指令片段是 Required');

/* ORDER 槽位 */
check(/export const ORDER = \{/.test(frag), '15. ORDER 槽位表已导出');
check(/pointer: 100/.test(frag), '16. 槽位间距 100（留插入空间）');

/* 单一真相源：没有重复的常量表 */
check(!/INSTRUCTION_ORDER/.test(frag), '17. 没有重复的 INSTRUCTION_ORDER 常量表（单一真相源）');

/* 无污染 */
const junk = /TODO|FIXME|XXX|HACK/.exec(frag);
check(junk === null, '18. 无污染标记', junk ? '发现: ' + junk[0] : '');

/* 源码依据（完整格式） */
check(/codex:codex-rs\/core\/src\/context\/contextual_user_message\.rs:1/.test(frag), '19. 引用 codex 片段统一 trait');
check(/codex:codex-rs\/core\/src\/context\/base_instructions\.rs:1/.test(frag), '20. 引用 codex 指令分层');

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
check(fail === 0, '21. 测试全过', 'pass=' + pass + ' fail=' + fail);
check(pass >= 2021, '22. 测试数不少于预期', 'pass=' + pass);

/* ★ 验收标准有测试钉住 */
check(/加一个新片段不需要改 KIND_ORDER/.test(test), '23. 验收标准「加片段不改枚举」有测试');
check(/order 优先于 kind/.test(test), '24. order 压过 kind 有测试');
check(/base < developer < user/.test(test), '25. 指令三层顺序有测试');
check(/空分支显式测/.test(test), '26. 空分支有测试');

console.log('\n=== 汇总 ===');
console.log(problems === 0 ? 'ARTIFACT-CHECK OK' : 'ARTIFACT-CHECK FAILED: ' + problems + ' 项');
process.exit(problems === 0 ? 0 : 1);
