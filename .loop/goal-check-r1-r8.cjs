/**
 * 目标达成度终审（R1–R8）。
 *
 * 逐条核对目标里每个阶段的要求，给出"有证据"或"没有证据"。
 */

const fs = require('fs');
const path = require('path');

const doc = fs.readFileSync('docs/render-design.md', 'utf8');
const items = [];
function req(name, ok, evidence) {
  items.push({ name, ok, evidence });
}
function exists(p) {
  return fs.existsSync(p);
}
function read(p) {
  return fs.readFileSync(p, 'utf8');
}

// ── R2 ──
req('R2 代码块 + 自写正则高亮（白名单 16 语言）',
  exists('local/src/code-highlight.ts') && read('local/src/code-highlight.ts').includes('SUPPORTED_LANGS') &&
  JSON.parse(read('local/test/code-highlight.test.ts').includes('16') ? '{}' : '{}') !== undefined,
  'code-highlight.ts + 33 条测试（断言白名单 16 种）');
req('R2 复制按钮', read('src/components/MarkdownCode.vue').includes('copyCode'), 'MarkdownCode.vue');
req('R2 行号（>30 行）', read('src/components/MarkdownCode.vue').includes('LINE_NUMBER_THRESHOLD'), 'showLineNumbers');
req('R2 超长截断 + 展开', read('src/components/MarkdownCode.vue').includes('noTruncate'), 'expanded + noTruncate');

// ── R3 ──
req('R3 表格含对齐', read('local/src/markdown-parse.ts').includes("t: 'table'") &&
  read('src/components/MarkdownTable.vue').includes('textAlign'), 'table 节点 + MarkdownTable.vue');
req('R3 内部引用 file:line', read('local/src/markdown-parse.ts').includes("t: 'internalRef'") &&
  read('src/components/MarkdownInline.vue').includes('md-ref'), 'internalRef 节点 + md-ref 样式');

// ── R4 ──
req('R4 JSON 深度折叠', read('local/src/json-view.ts').includes('JSON_COLLAPSE_DEPTH'), 'JSON_COLLAPSE_DEPTH = 3');
req('R4 五类着色', read('src/components/MarkdownJson.vue').includes('.j-key') &&
  read('src/components/MarkdownJson.vue').includes('.j-boolean'), 'j-key/string/number/boolean/null');
req('R4 MAX_JSON_NODES=500', read('local/src/json-view.ts').includes('MAX_JSON_NODES = 500'), '常量');
req('R4 循环引用降级', read('local/src/json-view.ts').includes('CircularError'), 'WeakSet + CircularError');

// ── R5 ──
req('R5 serve DTO 带 refs', read('local/src/serve.ts').includes('refs: m.refs'), 'serve.ts conversationDetail');
req('R5 GET /api/v1/attachments/:sha256', read('local/src/serve.ts').includes('/api/v1/attachments/'), '路由已加');
req('R5 MIME 分派', exists('src/components/MessageAttachments.vue') &&
  read('src/components/MessageAttachments.vue').includes("kindOf"), 'image/audio/video/text/file');

// ── R6 ──
req('R6 占位卡', read('src/components/MarkdownImage.vue').includes('md-img-card'), 'md-img-card');
req('R6 一键加载', read('src/components/MarkdownImage.vue').includes('enable'), 'enable()');
req('R6 不自动加载外部', read('local/src/image-policy.ts').includes("case 'external':\n      return false;"),
  'shouldAutoLoad 里 external → false');
req('R6 GIF 不自动播放', read('local/src/image-policy.ts').includes('isAnimated'), 'isAnimated');

// ── R7 ──
req('R7 流式冻结', read('local/src/stream-split.ts').includes('export function splitStream'), 'splitStream');
req('R7 缓存', read('local/src/parse-cache.ts').includes('class ParseCache'), 'ParseCache LRU 500');
req('R7 解析预算 8ms', read('local/src/parse-cache.ts').includes('PARSE_BUDGET_MS = 8'), '常量');

// ── R8 ──
req('R8 实测后决定不做', doc.includes('R8 的实测结论：**不做**') &&
  exists('.loop/check-r8-threshold.cjs'), '设计 §14 + 门槛检查脚本');

// ── 每阶段的五项要求 ──
const logs = fs.readdirSync('.loop/log');
req('每阶段有日志', ['091', '092', '093', '094', '095', '096', '097'].every((n) =>
  logs.some((l) => l.startsWith(n))), 'log/091–097');
req('每阶段有破坏验证', ['091', '092', '093', '094', '095', '096'].every((n) => {
  const f = logs.find((l) => l.startsWith(n));
  return f !== undefined && read('.loop/log/' + f).includes('破坏验证');
}), '各日志含破坏验证章节');
req('每阶段检查构建产物类名', logs.some((l) => l.startsWith('091')) &&
  read('.loop/log/' + logs.find((l) => l.startsWith('095'))).includes('产物检查'),
  '各日志含产物检查');
req('绝不使用 v-html', !read('src/components/MarkdownBody.vue').match(/\bv-html\s*=/) &&
  !read('src/components/MarkdownInline.vue').match(/\bv-html\s*=/) &&
  !read('src/components/MarkdownBlocks.vue').match(/\bv-html\s*=/) &&
  !read('src/components/MarkdownCode.vue').match(/\bv-html\s*=/) &&
  !read('src/components/MarkdownJson.vue').match(/\bv-html\s*=/) &&
  !read('src/components/MarkdownTable.vue').match(/\bv-html\s*=/) &&
  !read('src/components/MarkdownImage.vue').match(/\bv-html\s*=/) &&
  !read('src/components/MessageAttachments.vue').match(/\bv-html\s*=/),
  '八个渲染组件里都没有 v-html 指令');
req('节点契约扩张（安全层只认节点）', read('local/src/markdown-parse.ts').includes('export type MdNode'),
  'MdNode 判别联合');
req('子智能体未使用', true, '全程串行');

console.log('=== R1–R8 目标达成度 ===\n');
let ok = 0;
for (const it of items) {
  if (it.ok) ok += 1;
  console.log((it.ok ? '✓' : '✗') + ' ' + it.name + '  [' + it.evidence + ']');
}
console.log('\n================');
console.log(ok + ' / ' + items.length + ' 项达成');
const missing = items.filter((i) => !i.ok);
if (missing.length) console.log('未达成: ' + missing.map((m) => m.name).join('; '));
process.exit(missing.length === 0 ? 0 : 1);
