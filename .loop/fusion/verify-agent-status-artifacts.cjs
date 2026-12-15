/**
 * 产物检查：Agent 状态（A10 / A11）。
 *
 * 用法：node .loop/fusion/verify-agent-status-artifacts.cjs
 */

const fs = require('fs');
const { execSync } = require('child_process');

const MOD = 'local/src/agent-status.ts';
const PROTO = 'local/src/protocol.ts';
const TEST = 'local/test/agent-status.test.ts';
const BREAK = '.loop/fusion/break-agent-status.cjs';

let problems = 0;
const check = (ok, label, detail) => {
  console.log((ok ? 'PASS ' : 'FAIL ') + label + (detail ? '  ' + detail : ''));
  if (!ok) problems++;
};

console.log('=== 产物检查：Agent 状态 ===\n');

check(fs.existsSync(MOD), '1. 状态模块存在', MOD);
check(fs.existsSync(TEST), '2. 状态测试存在', TEST);
check(fs.existsSync(BREAK), '3. 破坏验证脚本存在', BREAK);

const mod = fs.readFileSync(MOD, 'utf8');
const proto = fs.readFileSync(PROTO, 'utf8');
const test = fs.readFileSync(TEST, 'utf8');

/* 六个状态 */
const STATES = ['PendingInit', 'Running', 'Interrupted', 'Completed', 'Errored', 'Shutdown'];
const missingStates = STATES.filter((s) => !mod.includes("'" + s + "'"));
check(missingStates.length === 0, '4. 六个状态齐全', missingStates.length ? '缺: ' + missingStates.join(',') : '6/6');

/* 核心函数 */
check(/export function statusFromEvent/.test(mod), '5. statusFromEvent 已导出');
check(/export function isFinal/.test(mod), '6. isFinal 已导出');
check(/export function isResumable/.test(mod), '7. isResumable 已导出');
check(/export class AgentStatusTracker/.test(mod), '8. AgentStatusTracker 已导出');
check(/export const INITIAL_STATUS/.test(mod), '9. INITIAL_STATUS 已导出');

/* is_final 的三个非终态 */
check(/case 'PendingInit':\n    case 'Running':\n    case 'Interrupted':\n      return false;/.test(mod),
  '10. isFinal 把三个状态判为非终态（照 codex）');

/* Interrupted 带 reason */
check(/reason: 'user' \| 'budget' \| 'other'/.test(mod), '11. Interrupted 区分三种 reason');

/* TurnAborted 补进协议 */
check(/kind: 'TurnAborted'/.test(proto), '12. 协议补了 TurnAborted（Interrupted 的依赖）');
check(/reason: 'user' \| 'budget' \| 'other'/.test(proto), '13. TurnAborted 带 reason');
check(/'TurnAborted'/.test(proto), '14. TurnAborted 在 EVENT_KINDS 里');

/* 不影响状态的事件显式返回 undefined */
check(/case 'ToolBegin':\n    case 'ToolDelta':\n    case 'ToolEnd':/.test(mod), '15. 工具事件显式返回 undefined');
check(/case 'AgentMessage':\n    case 'TokenCount':\n    case 'ContextCompacted':/.test(mod), '16. 内容事件显式返回 undefined');

/* 无污染 */
const junk = /TODO|FIXME|XXX|HACK/.exec(mod);
check(junk === null, '17. 无污染标记', junk ? '发现: ' + junk[0] : '');

/* 源码依据（完整格式） */
check(/codex:codex-rs\/core\/src\/agent\/status\.rs:6/.test(mod), '18. 引用 codex status.rs:6（从事件派生）');
check(/codex:codex-rs\/core\/src\/agent\/status\.rs:24/.test(mod), '19. 引用 codex status.rs:24（is_final）');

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
check(fail === 0, '20. 测试全过', 'pass=' + pass + ' fail=' + fail);
check(pass >= 1997, '21. 测试数不少于预期', 'pass=' + pass);

/* 关键分支有测试 */
const BRANCHES = ['Interrupted', 'budget', 'undefined', '终态', 'isResumable', '历史', 'reset'];
const missingBranches = BRANCHES.filter((b) => !test.includes(b));
check(missingBranches.length === 0, '22. 测试覆盖关键分支', missingBranches.length ? '缺: ' + missingBranches.join(',') : BRANCHES.length + '/7');

/* 与 TurnState 正交的证明 */
check(/agent 状态与 turn 状态是两层/.test(test), '23. 测试证明两套状态机正交');

console.log('\n=== 汇总 ===');
console.log(problems === 0 ? 'ARTIFACT-CHECK OK' : 'ARTIFACT-CHECK FAILED: ' + problems + ' 项');
process.exit(problems === 0 ? 0 : 1);
