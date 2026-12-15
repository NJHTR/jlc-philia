/**
 * 产物检查：会话协议（A34 / A35）。
 *
 * 用法：node .loop/fusion/verify-protocol-artifacts.cjs
 */

const fs = require('fs');
const { execSync } = require('child_process');

const PROTO = 'local/src/protocol.ts';
const TOOLS = 'local/src/tools.ts';
const PIPE = 'local/src/tool-pipeline.ts';
const TEST = 'local/test/protocol.test.ts';
const BREAK = '.loop/fusion/break-protocol.cjs';

let problems = 0;
const check = (ok, label, detail) => {
  console.log((ok ? 'PASS ' : 'FAIL ') + label + (detail ? '  ' + detail : ''));
  if (!ok) problems++;
};

console.log('=== 产物检查：会话协议 ===\n');

check(fs.existsSync(PROTO), '1. 协议模块存在', PROTO);
check(fs.existsSync(TEST), '2. 协议测试存在', TEST);
check(fs.existsSync(BREAK), '3. 破坏验证脚本存在', BREAK);

const proto = fs.readFileSync(PROTO, 'utf8');
const tools = fs.readFileSync(TOOLS, 'utf8');
const pipe = fs.readFileSync(PIPE, 'utf8');
const test = fs.readFileSync(TEST, 'utf8');

/* 变体清单 */
const OPS = ['Interrupt', 'UserInputAnswer', 'ApprovalResponse', 'Compact',
  'Shutdown', 'InterAgent', 'SuspendTurn', 'RecoverTurn'];
const missingOps = OPS.filter((o) => !proto.includes("'" + o + "'"));
check(missingOps.length === 0, '4. Op 八个变体齐全', missingOps.length ? '缺: ' + missingOps.join(',') : '8/8');

const EVTS = ['TurnStarted', 'TurnComplete', 'AgentMessage', 'TokenCount',
  'ToolBegin', 'ToolDelta', 'ToolEnd', 'ContextCompacted', 'Error'];
const missingEvts = EVTS.filter((e) => !proto.includes("'" + e + "'"));
check(missingEvts.length === 0, '5. EventMsg 九个变体齐全', missingEvts.length ? '缺: ' + missingEvts.join(',') : '9/9');

/* 核心类型 */
const TYPES = ['Op', 'EventMsg', 'PairTracker', 'PairViolation', 'ProtocolEmitter', 'EmittedEvent'];
const missingTypes = TYPES.filter((t) => !proto.includes(t));
check(missingTypes.length === 0, '6. 六个核心类型都在', missingTypes.length ? '缺: ' + missingTypes.join(',') : '6/6');

/* 配对机制真实存在 */
check(/opened\(/.test(proto) && /closed\(/.test(proto), '7. PairTracker 有开/关方法');
check(/drainUnpaired/.test(proto), '8. 有收尾报漏（drainUnpaired）');
check(/orphan-end/.test(proto), '9. 孤儿 End 被识别');
check(/orphan-delta/.test(proto), '10. 孤儿 delta 被识别');
check(/unpaire-begin/.test(proto), '11. 未关闭 Begin 被识别');

/* 接线：ToolPipeline 持有 protocol */
check(/readonly protocol: ProtocolEmitter \| undefined/.test(pipe), '12. ToolPipeline 持有协议发射器（可选）');
check(/options\.protocol/.test(pipe), '13. 构造时接收 protocol');

/* 接线：tools.ts 真的发 Begin/End */
check(/kind: 'ToolBegin'/.test(tools), '14. tools.ts 发 ToolBegin');
check(/kind: 'ToolEnd'/.test(tools), '15. tools.ts 发 ToolEnd');
check(/began = true/.test(tools), '16. 有 began 标记（防止孤儿 End）');
check(/if \(began\) \{/.test(tools), '17. 失败路径受 began 保护');

/* ④ start 段补上了 */
check(/trace\.push\('start'/.test(tools), '18. start 段真的被 push（补第 1 步的漏）');

/* 无污染 */
const junk = /TODO|FIXME|XXX|HACK/.exec(proto);
check(junk === null, '19. 无污染标记', junk ? '发现: ' + junk[0] : '');

/* 源码依据 */
check(/codex:codex-rs\/protocol\/src\/protocol\.rs:1/.test(proto), '20. 引用 codex protocol.rs（SQ/EQ）');
check(/codex:codex-rs\/protocol\/src\/protocol\.rs:1665/.test(proto), '21. 引用 codex ExecCommandBegin（配对依据）');
check(/codex:codex-rs\/protocol\/src\/protocol\.rs:698/.test(proto), '22. 引用 codex Op 28 变体');
check(/codex:codex-rs\/protocol\/src\/protocol\.rs:1550/.test(proto), '23. 引用 codex EventMsg 84 变体');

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
check(fail === 0, '24. 测试全过', 'pass=' + pass + ' fail=' + fail);
check(pass >= 1943, '25. 测试数不少于预期', 'pass=' + pass);

/* 关键分支有测试 */
const BRANCHES = ['orphan-end', 'unpaire-begin', 'orphan-delta', 'drainUnpaired',
  'began', 'ToolBegin', 'ToolEnd', 'pending'];
const missingBranches = BRANCHES.filter((b) => !test.includes(b));
check(missingBranches.length === 0, '26. 测试覆盖关键分支', missingBranches.length ? '缺: ' + missingBranches.join(',') : BRANCHES.length + '/8');

/* 向后兼容 */
check(/protocol\?: ProtocolEmitter/.test(pipe), '27. protocol 是可选（向后兼容）');

console.log('\n=== 汇总 ===');
console.log(problems === 0 ? 'ARTIFACT-CHECK OK' : 'ARTIFACT-CHECK FAILED: ' + problems + ' 项');
process.exit(problems === 0 ? 0 : 1);
