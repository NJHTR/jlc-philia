/**
 * 产物检查：时间抽象（A1–A6）。
 *
 * 用法：node .loop/fusion/verify-clock-artifacts.cjs
 */

const fs = require('fs');
const { execSync } = require('child_process');

const CLOCK = 'local/src/clock.ts';
const MSG = 'local/src/message.ts';
const TEST = 'local/test/clock.test.ts';
const BREAK = '.loop/fusion/break-clock.cjs';

let problems = 0;
const check = (ok, label, detail) => {
  console.log((ok ? 'PASS ' : 'FAIL ') + label + (detail ? '  ' + detail : ''));
  if (!ok) problems++;
};

console.log('=== 产物检查：时间抽象 ===\n');

check(fs.existsSync(CLOCK), '1. 时钟模块存在', CLOCK);
check(fs.existsSync(TEST), '2. 时钟测试存在', TEST);
check(fs.existsSync(BREAK), '3. 破坏验证脚本存在', BREAK);

const clock = fs.readFileSync(CLOCK, 'utf8');
const msg = fs.readFileSync(MSG, 'utf8');
const test = fs.readFileSync(TEST, 'utf8');

/* 核心类型 */
const TYPES = ['TimeProvider', 'ClockSource', 'SystemClock', 'FixedClock', 'ObservationClock', 'resolveClock'];
const missing = TYPES.filter((t) => !clock.includes(t));
check(missing.length === 0, '4. 六个核心类型都在', missing.length ? '缺: ' + missing.join(',') : '6/6');

/* A3 单调核心：必须有 max */
check(/Math\.max\(this\.lastAssignedMs, wallClockMs\)/.test(clock), '5. 单调分配器用 max（核心一行）');

/* A4 restore */
check(/restore\(historicalMs/.test(clock), '6. 有 restore 方法');
check(/Number\.isFinite\(ms\)/.test(clock), '7. restore 过滤非有限值');

/* A2 fail closed */
check(/clock source 是 external，但没有提供外部时钟/.test(clock), '8. external 缺 provider 时报错');
check(/clock source 是 fixed，但没有提供固定时钟/.test(clock), '9. fixed 缺 provider 时报错');
check(!/return external \?\?/.test(clock), '10. 没有静默降级（fail open）');

/* 接线：message.ts 真的用时钟 */
check(/import \{ ObservationClock, type TimeProvider \} from '\.\/clock\.js'/.test(msg), '11. message.ts 引入时钟');
check(/observationClock\?: ObservationClock/.test(msg), '12. appendMessage 接受观察时钟');
check(/formatTs\(options\)/.test(msg), '13. ts 走 formatTs（不是直接 new Date）');
check(/draft\.ts \?\? formatTs/.test(msg), '14. 显式 draft.ts 优先级最高');

/* 无污染 */
const junk = /TODO|FIXME|XXX|HACK/.exec(clock);
check(junk === null, '15. 无污染标记', junk ? '发现: ' + junk[0] : '');

/* 源码依据（完整格式） */
check(/codex:codex-rs\/core\/src\/current_time\.rs:18/.test(clock), '16. 引用 TimeProvider trait');
check(/codex:codex-rs\/core\/src\/current_time\.rs:28/.test(clock), '17. 引用 SystemTimeProvider');
check(/codex:codex-rs\/core\/src\/current_time\.rs:43/.test(clock), '18. 引用 resolve_time_provider（fail closed）');
check(/codex:codex-rs\/core\/src\/config\/mod\.rs:1451/.test(clock), '19. 引用 clock_source 配置');
check(/codex:codex-rs\/core\/src\/observation_clock\.rs:20/.test(clock), '20. 引用单调分配器 max');
check(/codex:codex-rs\/core\/src\/observation_clock\.rs:11/.test(clock), '21. 引用 restore');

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
check(fail === 0, '22. 测试全过', 'pass=' + pass + ' fail=' + fail);
check(pass >= 1970, '23. 测试数不少于预期', 'pass=' + pass);

/* 关键分支有测试 */
const BRANCHES = ['回拨', 'fail closed', 'restore', 'reset', 'advance', '单调'];
const missingBranches = BRANCHES.filter((b) => !test.includes(b));
check(missingBranches.length === 0, '24. 测试覆盖关键分支', missingBranches.length ? '缺: ' + missingBranches.join(',') : BRANCHES.length + '/6');

/* I4 已答复：逐处分类 */
check(/formatTs/.test(clock) || /formatTs/.test(msg), '25. I4 相关：时间戳走统一出口');

console.log('\n=== 汇总 ===');
console.log(problems === 0 ? 'ARTIFACT-CHECK OK' : 'ARTIFACT-CHECK FAILED: ' + problems + ' 项');
process.exit(problems === 0 ? 0 : 1);
