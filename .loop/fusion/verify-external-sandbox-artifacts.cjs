/**
 * 产物检查：第 4 档沙箱（A36）。
 *
 * 用法：node .loop/fusion/verify-external-sandbox-artifacts.cjs
 */

const fs = require('fs');
const { execSync } = require('child_process');

const MOD = 'local/src/external-sandbox.ts';
const SEAM = 'local/src/sandbox-seam.ts';
const TEST = 'local/test/external-sandbox.test.ts';
const BREAK = '.loop/fusion/break-external-sandbox.cjs';

let problems = 0;
const check = (ok, label, detail) => {
  console.log((ok ? 'PASS ' : 'FAIL ') + label + (detail ? '  ' + detail : ''));
  if (!ok) problems++;
};

console.log('=== 产物检查：第 4 档沙箱 ===\n');

check(fs.existsSync(MOD), '1. 模块存在', MOD);
check(fs.existsSync(TEST), '2. 测试存在', TEST);
check(fs.existsSync(BREAK), '3. 破坏验证脚本存在', BREAK);

const mod = fs.readFileSync(MOD, 'utf8');
const seam = fs.readFileSync(SEAM, 'utf8');
const test = fs.readFileSync(TEST, 'utf8');

/* 四档 */
check(/ExtendedSandboxMode = SandboxMode \| 'external'/.test(mod), '4. 扩展模式类型（叠加而非改既有）');
check(/EXTERNAL_SANDBOX_MODE = 'external'/.test(mod), '5. 第 4 档常量');

/* ★ 核心命题 */
check(/isolationOwner/.test(mod), '6. isolationOwner 已导出（谁负责隔离）');
check(/mustStillCheck: true/.test(mod), '7. mustStillCheck 恒为 true 字面量');
check(/仍然检查/.test(mod), '8. 注释写明「仍然检查」');
check(!/mustStillCheck: false/.test(mod.replace(/false as unknown as true/g, '')), '9. 没有 mustStillCheck 为 false 的分支');

/* ★★★ fail-closed 的最后一道 */
check(/没有经过权限闸门/.test(mod), '10. 没经闸门时抛错（fail-closed 最后一道）');
check(/缺 isolationNote/.test(mod), '11. external 缺说明时抛错');

/* 不绕过既有 */
check(/asksProvider: false/.test(mod), '12. external 不问我方 provider');
check(/closed: false/.test(mod), '13. external 不被当成「不可用」');
check(/是两件事/.test(mod) && /不可用/.test(mod) && /不约束/.test(mod),
  '14. 注释说明「不可用」与「不约束」是两件事');

/* 降级 */
check(/toSandboxModeForConfine/.test(mod), '15. 降级函数已导出');
check(/danger-full-access' : mode/.test(mod), '16. external 降级为 danger-full-access（包装层）');

/* ★ 纯增量：不改既有 */
check(
  /export type SandboxMode = 'read-only' \| 'workspace-write' \| 'danger-full-access';/.test(seam),
  '17. 既有 SandboxMode 未被改动',
);
check(!seam.includes("'external'"), '18. sandbox-seam 里没有 external');

/* 只 import type */
const imports = mod.match(/^import .*$/gm) ?? [];
check(imports.every((l) => l.startsWith('import type')), '19. 只 import type',
  imports.join('; '));

/* 无污染 */
const junk = /TODO|FIXME|XXX|HACK/.exec(mod);
check(junk === null, '20. 无污染标记', junk ? '发现: ' + junk[0] : '');

/* 源码依据（完整格式） */
check(/codex:codex-rs\/protocol\/src\/protocol\.rs:1285/.test(mod), '21. 引用 codex ExternalSandbox :1285');
check(/codex:codex-rs\/protocol\/src\/protocol\.rs:1271/.test(mod), '22. 引用 codex DangerFullAccess :1271');
check(/codex:codex-rs\/protocol\/src\/protocol\.rs:1275/.test(mod), '23. 引用 codex ReadOnly :1275');
check(/codex:codex-rs\/protocol\/src\/protocol\.rs:1294/.test(mod), '24. 引用 codex WorkspaceWrite :1294');
check(/codex:codex-rs\/core\/src\/sandboxing\/mod\.rs:1/.test(mod), '25. 引用 codex sandboxing/mod.rs');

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
check(pass >= 2173, '27. 测试数不少于预期', 'pass=' + pass);

/* 关键分支有测试 */
const BRANCHES = ['isolationOwner', 'mustStillCheck', '权限闸门', 'isolationNote', 'danger-full-access', 'owner'];
const missingBranches = BRANCHES.filter((b) => !test.includes(b));
check(missingBranches.length === 0, '28. 测试覆盖关键分支', missingBranches.length ? '缺: ' + missingBranches.join(',') : BRANCHES.length + '/6');

/* 核心命题有测试钉住 */
check(/★★★ 没有任何一档的 mustStillCheck 是 false/.test(test), '29. 「无一档免除检查」有测试');
check(/改变的只是「谁来隔离」/.test(test) || /唯一本质区别/.test(test), '30. 「谁来隔离 vs 检查做不做」有测试');

/* 备份机制 */
check(/BACKUP/.test(fs.readFileSync(BREAK, 'utf8')), '31. 破坏验证有自愈备份');

console.log('\n=== 汇总 ===');
console.log(problems === 0 ? 'ARTIFACT-CHECK OK' : 'ARTIFACT-CHECK FAILED: ' + problems + ' 项');
process.exit(problems === 0 ? 0 : 1);
