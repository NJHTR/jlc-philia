/**
 * 产物检查：MCP（A39–A44）。
 *
 * 用法：node .loop/fusion/verify-mcp-artifacts.cjs
 */

const fs = require('fs');
const { execSync } = require('child_process');

const MOD = 'local/src/mcp.ts';
const TEST = 'local/test/mcp.test.ts';
const BREAK = '.loop/fusion/break-mcp.cjs';

let problems = 0;
const check = (ok, label, detail) => {
  console.log((ok ? 'PASS ' : 'FAIL ') + label + (detail ? '  ' + detail : ''));
  if (!ok) problems++;
};

console.log('=== 产物检查：MCP ===\n');

check(fs.existsSync(MOD), '1. MCP 模块存在', MOD);
check(fs.existsSync(TEST), '2. MCP 测试存在', TEST);
check(fs.existsSync(BREAK), '3. 破坏验证脚本存在', BREAK);

const mod = fs.readFileSync(MOD, 'utf8');
const test = fs.readFileSync(TEST, 'utf8');

/* A39 三层分离 */
check(/McpTransport/.test(mod), '4. 传输层抽象（A39 第一层）');
check(/McpCatalog/.test(mod), '5. 目录层（A39 第二层）');
check(/McpBinding/.test(mod), '6. 绑定层（A39 第三层）');

/* A40 两段 */
check(/export function prepareCall/.test(mod), '7. prepareCall 已导出（A40 准备段）');
check(/PreparedMcpCall/.test(mod), '8. PreparedMcpCall 带权限档案');
check(/prepareCall/.test(mod) && /execute: async/.test(mod), '9. 准备与执行分开两段');

/* A41 不改身份 + 暴露模式 */
check(/不改身份|without changing/.test(mod), '10. 说明「不改身份」约束');
check(/exposure/.test(mod), '11. 暴露模式字段');
check(/export function visibleServers/.test(mod), '12. visibleServers 已导出');

/* ★ A44 两种传输 */
check(/McpTransportKind = 'http' \| 'stdio'/.test(mod), '13. 两种传输 http/stdio（A44）');
check(/transport === 'http'/.test(mod) && /transport === 'stdio'/.test(mod), '14. 两种传输分别处理');

/* ★ A42 可信访问 */
check(/export interface TrustedPolicy/.test(mod), '15. TrustedPolicy 已导出');
check(/export function checkTrust/.test(mod), '16. checkTrust 已导出');
check(/allowedHosts/.test(mod), '17. 白名单在策略里（不在声明里）');

/* ★★ 与工具管线衔接 */
check(/export function toToolDefinitions/.test(mod), '18. toToolDefinitions 已导出（与 A18 衔接）');
check(/A18/.test(mod), '19. 注释说明与 A18 管线衔接');
check(/ToolDefinition/.test(mod), '20. 产出我方 ToolDefinition');

/* 保守映射 */
check(/idempotent: false/.test(mod), '21. 保守：idempotent false');
check(/sideEffect: 'irreversible'/.test(mod), '22. 保守：sideEffect irreversible');
check(/isConcurrencySafe: \(\) => false/.test(mod), '23. 保守：不并行');
check(/workspace: 'none'/.test(mod), '24. workspace none（MCP 碰服务器文件系统）');

/* schema 转换 */
check(/export function toLocalSchema/.test(mod), '25. toLocalSchema 已导出');
check(/有限联合/.test(mod), '26. 注释说明我方 schema 是有限联合');
check(/明确拒绝|回落/.test(mod), '27. 说明表达不了时的处理');

/* 无污染 */
const junk = /TODO|FIXME|XXX|HACK/.exec(mod);
check(junk === null, '28. 无污染标记', junk ? '发现: ' + junk[0] : '');

/* 源码依据（完整格式） */
check(/codex:codex-rs\/codex-mcp\/src\/runtime\.rs:1/.test(mod), '29. 引用 codex runtime.rs（三层分离）');
check(/codex:codex-rs\/codex-mcp\/src\/binding\.rs:38/.test(mod), '30. 引用 codex binding.rs（不可变目录）');
check(/codex:codex-rs\/codex-mcp\/src\/catalog\.rs:1/.test(mod), '31. 引用 codex catalog.rs（不改身份）');
check(/codex:codex-rs\/codex-mcp\/src\/trusted_access\.rs:1/.test(mod), '32. 引用 codex trusted_access.rs');

/* 不连网 */
check(!/fetch\(/.test(mod), '33. 模块内不发网络请求（传输注入）');
check(!/child_process/.test(mod), '34. 模块内不起进程（传输注入）');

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
check(fail === 0, '35. 测试全过', 'pass=' + pass + ' fail=' + fail);
check(pass >= 2098, '36. 测试数不少于预期', 'pass=' + pass);

/* 关键分支有测试 */
const BRANCHES = ['不改身份', 'untrusted', '隐藏', '前缀', '清洗', '白名单', '转换', '管线'];
const missingBranches = BRANCHES.filter((b) => !test.includes(b));
check(missingBranches.length === 0, '37. 测试覆盖关键分支', missingBranches.length ? '缺: ' + missingBranches.join(',') : BRANCHES.length + '/8');

/* I31 已裁决 */
check(/先做客户端|客户端优先/.test(mod), '38. I31 已裁决：先做客户端');

/* 备份机制（修上轮工具缺陷） */
check(/BACKUP/.test(mod) || fs.readFileSync(BREAK, 'utf8').includes('BACKUP'), '39. 破坏验证有自愈备份');

console.log('\n=== 汇总 ===');
console.log(problems === 0 ? 'ARTIFACT-CHECK OK' : 'ARTIFACT-CHECK FAILED: ' + problems + ' 项');
process.exit(problems === 0 ? 0 : 1);
