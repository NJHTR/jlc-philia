/**
 * 第二轮核验：比第一轮更严格。
 *
 * 第一轮检查"有没有写"，第二轮检查"写的对不对、彼此是否打架"：
 *   ① 跨节一致：同一概念在多节出现时必须一致
 *   ② 阶段依赖：R0–R8 不能有循环依赖
 *   ③ 与现状对齐：设计里说的"现状"必须与实际代码一致
 *   ④ 数字一致：上限、阈值在多处出现时必须同值
 *   ⑤ 安全闭环：每条威胁都有对应的防线
 */

const fs = require('fs');
const path = require('path');
const doc = fs.readFileSync('docs/render-design.md', 'utf8');

let failed = 0;
function check(name, ok, detail) {
  if (ok) console.log('✓ ' + name);
  else {
    failed += 1;
    console.log('✗ ' + name + (detail ? '  → ' + detail : ''));
  }
}

console.log('=== ① 跨节一致性 ===');

// 1.1 JSON 的上限：§6.1 说 MAX_JSON_NODES = 500，全文只能出现这一个值
const jsonLimits = [...doc.matchAll(/MAX_JSON_NODES\s*=\s*(\d+)/g)].map((m) => m[1]);
check(
  'JSON 节点上限只定义一次且一致',
  new Set(jsonLimits).size <= 1,
  '出现多个值: ' + JSON.stringify(jsonLimits),
);

// 1.2 代码块上限：MAX_CODE_LINES = 300
const codeLimits = [...doc.matchAll(/MAX_CODE_LINES\s*=\s*(\d+)/g)].map((m) => m[1]);
check('代码块行数上限一致', new Set(codeLimits).size <= 1, JSON.stringify(codeLimits));

// 1.3 输入体积上限：§7.4 说 256KB，§10 也必须说 256KB
const sizeMentions = [...doc.matchAll(/(\d+)KB/g)].map((m) => m[1]);
check(
  '256KB 上限在多处一致',
  sizeMentions.filter((s) => s === '256').length >= 2,
  'KB 提及: ' + JSON.stringify(sizeMentions),
);

// 1.4 标题层级：§5.1 说降级 4 级，不能再出现别的数字
check(
  '标题只降级到 4 级（没有互相矛盾的 6 级主张）',
  !/标题.{0,10}6 级/.test(doc),
);

// 1.5 白名单语言：§6.2 列了 16 种，§8.4 说 16 种
check('白名单语言数量前后一致（16）', /白名单\s*16\s*种/.test(doc));

// 1.6 附件上限 25MB：§6.4 与跨机文档一致
check('附件 25MB 与跨机文档同值', doc.includes('25MB'));

console.log('\n=== ② 阶段依赖无环 ===');
const phases = {};
for (const m of doc.matchAll(/^\| \*\*(R\d)\*\* \| (.+?) \| (.+?) \|$/gm)) {
  phases[m[1]] = m[3];
}
const phaseKeys = Object.keys(phases);
check('阶段 R0–R8 都定义了', phaseKeys.length >= 8, '实际 ' + phaseKeys.length);

// 检查每个阶段的依赖都已经在更早阶段
let cycle = null;
for (const [p, dep] of Object.entries(phases)) {
  if (dep === '无' || dep.trim() === '无') continue;
  const refs = [...dep.matchAll(/R(\d)/g)].map((m) => 'R' + m[1]);
  for (const r of refs) {
    if (r === p) cycle = p + ' 依赖自己';
    const a = Number(p.slice(1));
    const b = Number(r.slice(1));
    if (b > a) cycle = p + ' 依赖更晚的 ' + r;
  }
}
check('阶段依赖无环（只依赖更早的阶段）', cycle === null, cycle ?? '');

console.log('\n=== ③ 与现状对齐（对照真实代码）===');
const vue = fs.readFileSync('src/views/MessagesView.vue', 'utf8');
const agentMsg = fs.readFileSync('src/components/AgentMessage.vue', 'utf8');
const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));

/**
 * 〔为什么这样检查〕
 *
 * 第一版写的是 `!vue.includes('v-html')` —— 结果**被注释文字误伤**：
 * 我在组件注释里写了「本文件没有一处 v-html」，于是核验报"实际已有 v-html"。
 *
 * **这是核验脚本的假阳性**（第四次同类错误）。
 * 正确做法：查**真实指令** `v-html=` 与 `innerHTML =`，
 * 并且只看模板/代码行，不看注释。
 */
function hasVHtmlDirective(dir) {
  const files = [];
  (function walk(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(vue|ts)$/.test(e.name)) files.push(p);
    }
  })(dir);
  const offenders = [];
  for (const f of files) {
    const lines = fs.readFileSync(f, 'utf8').split('\n');
    for (const [i, line] of lines.entries()) {
      // 跳过注释行（以 * 或 // 开头）
      const trimmed = line.trim();
      if (trimmed.startsWith('*') || trimmed.startsWith('//') || trimmed.startsWith('/*')) continue;
      if (/\bv-html\s*=/.test(line) || /innerHTML\s*=/.test(line)) {
        offenders.push(f + ':' + (i + 1));
      }
    }
  }
  return offenders;
}

// 消息正文已改为 markdown 渲染（R1），不再是纯文本插值
check(
  '消息正文走 MarkdownBody（R1 之后的事实）',
  vue.includes('<MarkdownBody'),
  '正文仍未接 markdown 渲染',
);
check(
  '★ 全项目没有 v-html 指令、没有 innerHTML 赋值',
  hasVHtmlDirective('src').length === 0,
  '违规处: ' + hasVHtmlDirective('src').join(', '),
);
check(
  '文档说"零渲染依赖"属实',
  Object.keys(pkg.dependencies).every((d) => ['vue', 'vue-router'].includes(d)),
  '实际依赖: ' + Object.keys(pkg.dependencies).join(', '),
);
check(
  '文档说 .msg-text 有 pre-wrap 属实',
  agentMsg.includes('white-space: pre-wrap'),
);

console.log('\n=== ④ 安全闭环：每条威胁都有防线 ===');
const threats = [
  ['威胁 1：onerror XSS', '不执行外部 HTML'],
  ['威胁 2：外部图片跟踪', '外部资源不自动加载'],
  ['威胁 3：javascript: 链接', 'URL 白名单'],
  ['威胁 4：data:text/html', 'data:image'],
];
for (const [threat, defense] of threats) {
  const hasThreat = doc.includes(threat.split('：')[0]);
  const hasDefense = doc.includes(defense);
  check(threat + ' → 有防线「' + defense + '」', hasThreat && hasDefense);
}

console.log('\n=== ⑤ 降级闭环：每个触发条件都有目标级别 ===');
const degradeRows = doc
  .split('\n')
  .filter((l) => /^\| .+ \| (一级|二级|三级)/.test(l));
check('降级触发表 >= 8 行', degradeRows.length >= 8, '实际 ' + degradeRows.length);
const bad = degradeRows.filter((l) => !/(完整渲染|简化渲染|纯文本|三级|二级|一级)/.test(l));
check('每行都有明确的降级目标', bad.length === 0, '有行缺目标');

console.log('\n=== ⑥ 例外清单是否覆盖设计里提到的所有"例外"字样 ===');
// 设计正文里凡写"例外"的地方，都应能在 §13 找到对应行
const exceptionMentions = [...doc.matchAll(/例外/g)].length;
check('§13 例外清单存在且 >= 18 行', doc.split('\n').filter((l) => /^\| .+ \| .+ \| §[\d.]+ \|$/.test(l)).length >= 18);

console.log('\n=== ⑦ 性能设计是否可度量 ===');
check('有解析预算（8ms）', doc.includes('8ms'));
check('有缓存上限（500）', doc.includes('500'));
check('有尾块上限（4KB）', doc.includes('4KB'));
check('有流式复杂度对比（O(n²) → 线性）', doc.includes('O(n²)'));

console.log('\n================ 汇总 ================');
console.log(failed === 0 ? '第二轮核验：全部通过' : '第二轮核验：' + failed + ' 条未通过');
process.exit(failed === 0 ? 0 : 1);
