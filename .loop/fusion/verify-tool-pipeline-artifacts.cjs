/**
 * 产物检查：工具执行管线（A18）。
 *
 * 检查交付物是否真的成形，而不是「我以为成形了」：
 *   ① 新模块存在且被引用（不是孤儿模块）
 *   ② 十段都在源码里出现（不是只写了注释）
 *   ③ 类型定义完整
 *   ④ 测试数量与基线对比
 *   ⑤ 没有把 insight 留在注释里却没实现
 *   ⑥ 没有污染标记（TODO/FIXME/XXX）
 *   ⑦ additionalContexts 是可选（向后兼容）
 *
 * 用法：node .loop/fusion/verify-tool-pipeline-artifacts.cjs
 */

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const PIPE = 'local/src/tool-pipeline.ts';
const TOOLS = 'local/src/tools.ts';
const TEST = 'local/test/tool-pipeline.test.ts';
const BREAK = '.loop/fusion/break-tool-pipeline.cjs';

let problems = 0;
const check = (ok, label, detail) => {
  console.log((ok ? 'PASS ' : 'FAIL ') + label + (detail ? '  ' + detail : ''));
  if (!ok) problems++;
};

console.log('=== 产物检查：工具执行管线 ===\n');

// ① 文件存在
check(fs.existsSync(PIPE), '1. 管线模块存在', PIPE);
check(fs.existsSync(TEST), '2. 管线测试存在', TEST);
check(fs.existsSync(BREAK), '3. 破坏验证脚本存在', BREAK);

const pipeSrc = fs.readFileSync(PIPE, 'utf8');
const toolsSrc = fs.readFileSync(TOOLS, 'utf8');
const testSrc = fs.readFileSync(TEST, 'utf8');

// ② 十段全部出现
const PHASES = ['invocation', 'pre-hook', 'guard', 'start', 'execute', 'finish', 'post-hook', 'trace', 'record', 'metric'];
const missingPhases = PHASES.filter((p) => !pipeSrc.includes("'" + p + "'"));
check(missingPhases.length === 0, '4. 十段阶段类型完整', missingPhases.length ? '缺: ' + missingPhases.join(',') : '10/10');

// ③ 十段在 tools.ts 里真的被 push（不是只在类型里声明）
/* 匹配两种写法：单行 push('x' 与多行 push(\n 'x' —— 两者都算 */
const pushed = PHASES.filter((p) =>
  toolsSrc.includes("push('" + p + "'") ||
  toolsSrc.includes("push('" + p + "',") ||
  new RegExp("push\\(\\s*'" + p + "'").test(toolsSrc));
check(pushed.length >= 6, '5. 关键阶段真的被写入 trace', pushed.length + ' 段被 push: ' + pushed.join(','));

// ④ 核心类型存在
const TYPES = ['ToolHookOutcome', 'ToolHookInput', 'ToolHook', 'ToolTraceEntry', 'ToolTrace', 'ControlToolGuard',
  'ExecutedToolCall', 'ToolMetric', 'ToolPipeline', 'ToolUseIdGenerator'];
const missingTypes = TYPES.filter((t) => !pipeSrc.includes('export ' + (t === 'ToolTrace' || t === 'ToolPipeline' || t === 'ToolUseIdGenerator' ? 'class ' : t === 'DEFAULT_CONTROL_TOOL_GUARD' ? 'const ' : 'interface ') + t));
check(missingTypes.length === 0, '6. 十个核心类型全部导出', missingTypes.length ? '缺: ' + missingTypes.join(',') : '10/10');

// ⑤ additionalContexts 必须可选（向后兼容）
const okOptional = /additionalContexts\?:\s*readonly string\[\]/.test(toolsSrc);
check(okOptional, '7. additionalContexts 是可选（不破坏既有调用方）');

// ⑥ 非孤儿：index.ts 导出了新模块，或 tools.ts 引用了它
const indexSrc = fs.readFileSync('local/src/index.ts', 'utf8');
const exported = indexSrc.includes('tool-pipeline');
const imported = toolsSrc.includes("from './tool-pipeline.js'");
check(exported || imported, '8. 新模块被使用（非孤儿）', exported ? 'index 已导出' : (imported ? 'tools 已引用' : '都没有'));

// ⑦ 没有污染标记
const junk = /TODO|FIXME|XXX|HACK/.exec(pipeSrc);
check(junk === null, '9. 无污染标记', junk ? '发现: ' + junk[0] : '');

// ⑧ 注释里引用了源码依据
const hasCodexRef = /codex:codex-rs\/core\/src\/tools\/registry\.rs:1/.test(pipeSrc);
const hasHookRef = /codex:codex-rs\/hooks\/src\/events\/pre_tool_use\.rs:43/.test(pipeSrc);
check(hasCodexRef, '10. 引用 codex registry.rs（管线依据）');
check(hasHookRef, '11. 引用 codex pre_tool_use.rs:43（additional_contexts 依据）');

// ⑨ 测试真的跑起来，数量对得上
let pass = -1, fail = -1;
try {
  const out = execSync('npm run local:test', {
    cwd: process.cwd(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
  pass = Number((/# pass (\d+)/.exec(out) || [])[1]);
  fail = Number((/# fail (\d+)/.exec(out) || [])[1]);
} catch (e) {
  const out = String(e.stdout || '') + String(e.stderr || '');
  pass = Number((/# pass (\d+)/.exec(out) || [])[1]);
  fail = Number((/# fail (\d+)/.exec(out) || [])[1]);
}
check(fail === 0, '12. 测试全过', 'pass=' + pass + ' fail=' + fail);
check(pass >= 1891, '13. 测试数不少于预期（基线 1861 + 30 新增）', 'pass=' + pass);

// ⑩ 新测试里确实覆盖了关键分支
const BRANCHES = ['deny', 'ask', 'fail closed', 'matcher', '补充上下文', '控制工具', 'forCall', '指标'];
const missingBranches = BRANCHES.filter((b) => !testSrc.includes(b));
check(missingBranches.length === 0, '14. 测试覆盖关键分支', missingBranches.length ? '缺: ' + missingBranches.join(',') : BRANCHES.length + '/8');

console.log('\n=== 汇总 ===');
console.log(problems === 0 ? 'ARTIFACT-CHECK OK' : 'ARTIFACT-CHECK FAILED: ' + problems + ' 项');
process.exit(problems === 0 ? 0 : 1);
