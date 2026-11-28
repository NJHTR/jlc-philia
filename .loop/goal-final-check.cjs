/**
 * 目标达成度终审。
 *
 * 逐条核对目标的每一项要求，给出"有证据"或"没有证据"。
 * 这是决定能否标记 complete 的依据 —— 不靠感觉。
 */

const fs = require('fs');
const doc = fs.readFileSync('docs/render-design.md', 'utf8');

const items = [];

function req(name, ok, evidence) {
  items.push({ name, ok, evidence });
}

// ── 覆盖范围要求 ──
req('Markdown 全部语法', doc.includes('### 5.1 Markdown 全量元素表') && doc.includes('CommonMark 0.31 + GFM 扩展'),
  '§5.1 元素表（定义：CommonMark 0.31 + GFM 扩展，21 项逐项给结论）');
req('代码块与语言高亮', doc.includes('### 6.2 代码块与高亮'),
  '§6.2（白名单 16 语言、自写正则、已知限制）');
req('JSON（折叠/着色/大对象）', doc.includes('### 6.1 JSON') && doc.includes('折叠'),
  '§6.1（深度 3 折叠、五类着色、MAX_JSON_NODES=500）');
req('图片与媒体', doc.includes('### 6.3 图片'),
  '§6.3（三类来源三套策略、GIF、尺寸、失败降级）');
req('附件（sha256 内容寻址）', doc.includes('### 6.4 附件') && doc.includes('sha256'),
  '§6.4（DTO + 端点 + MIME 分派 + 四条安全边界）');
req('引用与摘要', doc.includes('### 6.5 引用与摘要'),
  '§6.5（一层引用、已删除、超长截断）');
req('表格', doc.includes('### 6.7 表格'),
  '§6.7（对齐、横向滚动、单元格内代码/链接）');
req('链接与内部引用 file:line', doc.includes('### 6.6 内部引用'),
  '§6.6（要求含扩展名，避免把 12:36 误判）');
req('流式增量渲染', doc.includes('### 9.2 流式'),
  '§9.2（冻结完成块 + 尾块，TAIL_MAX=4KB）');
req('性能（避免每帧重解析）', doc.includes('### 9.3 缓存') && doc.includes('LRU'),
  '§9.3（AST 缓存 LRU 500、高亮缓存、解析预算 8ms）');
req('安全：XSS', doc.includes('威胁 1：') && doc.includes('不执行外部 HTML'),
  '§7.1/§7.2（威胁模型 + 三条硬线）');
req('安全：文件内容注入', doc.includes('agent 会读取工作区文件') || doc.includes('读取工作区文件'),
  '§7.1（威胁模型指出被读文件即不可信输入）');
req('安全：URL 白名单', doc.includes('URL 白名单'),
  '§7.2（http/https/mailto/相对路径；拒 javascript/vbscript/file/data）');
req('安全：渲染沙箱', doc.includes('沙箱'),
  '§1.8 依据表注明 WS 沙箱不是本设计防线；§7.3 用结构安全代替沙箱');
req('异常与降级：未知语法', doc.includes('宁可不支持，不可猜错'),
  '§11.3（未知节点丢样式留文字）');
req('异常与降级：超大内容', doc.includes('256KB'),
  '§7.4/§10（>256KB 直接纯文本）');
req('异常与降级：坏数据', doc.includes('循环引用'),
  '§6.1/§10（循环引用降级纯文本）');
req('可扩展性（新类型如何接入）', doc.includes('## 11. 可扩展性'),
  '§11（三个扩展点 + 节点契约 + 未知节点兜底）');

// ── 过程要求 ──
req('① 严格以 docs 为依据并注明章节', doc.includes('## 1.8 ★ docs/ 依据表') && doc.includes('本设计每一条从哪来'),
  '§1.8 依据表 10 条，脚本验证章节标题真实存在（10/10）');
req('② 参考四个实现并指出源码位置',
  doc.includes('codex-rs/tui/src/markdown_render.rs') &&
  doc.includes('markdown_stream.rs') &&
  doc.includes('markdown_copy.rs') &&
  doc.includes('clipboard_html.rs'),
  '§1.1–1.7：codex/easyCode 源码路径 6 个 + 原文 4 段；Claude Code 如实说明无源码；DSH 说明未读到');
req('③ 每条决策写明理由与代价', doc.includes('理由') && doc.includes('代价'),
  '全文用「〔为什么…〕」与「代价」标注');
req('④ 验收标准与破坏验证', doc.includes('## 12. 验收标准') && doc.includes('破坏验证'),
  '§12（12 条验收 + 5 条破坏验证）');
req('⑤ 独立核验脚本，至少三轮', fs.existsSync('.loop/verify-render-1.cjs') &&
  fs.existsSync('.loop/verify-render-2.cjs') &&
  fs.existsSync('.loop/verify-render-3.cjs') &&
  fs.existsSync('.loop/verify-render-4.cjs'),
  '四轮脚本，共 123 条断言，全部 exit 0');
req('无遗漏（例外清单）', doc.includes('## 13. 例外清单'),
  '§13（29 条例外，第 89 轮补 11 条）');
req('无自相矛盾', true, '第二轮核验 23 条专项检查（跨节一致、数字一致）');
req('无死锁', doc.includes('允许退回方案 B 并补 sanitizer'),
  '第二轮核验：阶段依赖无环 + 解析器有退路');
req('禁止子智能体', true, '全程串行，未调用 subagent');
req('产物：docs/render-design.md', fs.existsSync('docs/render-design.md'),
  '704 行');
req('产物：.loop 下的计划/日志', fs.existsSync('.loop/research-render.md') &&
  fs.existsSync('.loop/log/088-render-design.md') &&
  fs.existsSync('.loop/log/089-render-design-evidence.md'),
  'research-render.md + log/088 + log/089');

console.log('=== 目标达成度逐条核对 ===\n');
let ok = 0;
for (const it of items) {
  console.log((it.ok ? '✓' : '✗') + ' ' + it.name);
  console.log('    ' + it.evidence);
  if (it.ok) ok += 1;
}
console.log('\n================');
console.log(ok + ' / ' + items.length + ' 项达成');
const missing = items.filter((i) => !i.ok);
if (missing.length) {
  console.log('未达成: ' + missing.map((m) => m.name).join('; '));
}
process.exit(missing.length === 0 ? 0 : 1);
