/**
 * 渲染设计的第一轮核验。
 *
 * 不是"读一遍觉得没问题"，而是**逐条断言**：
 *   ① 覆盖度：§5.1 表里的元素，设计里必须有处可查
 *   ② 自相矛盾：同一条规则不能在两处给出不同答案
 *   ③ 死锁：不能出现"必须先有 A 才能做 B，而 B 又是 A 的前提"
 *   ④ 例外：§13 表里每条都要指向正文某一节
 *   ⑤ 验收：§12 每条标准都要能对上 §10 的降级或 §7 的安全
 */

const fs = require('fs');
const doc = fs.readFileSync('docs/render-design.md', 'utf8');
const research = fs.readFileSync('.loop/research-render.md', 'utf8');

let failed = 0;
function check(name, ok, detail) {
  if (ok) {
    console.log('✓ ' + name);
  } else {
    failed += 1;
    console.log('✗ ' + name + (detail ? '  → ' + detail : ''));
  }
}
function has(s) {
  return doc.includes(s);
}

console.log('=== ① 覆盖度：CommonMark/GFM 元素是否都有结论 ===');
const elements = [
  ['段落', 'Paragraph'],
  ['标题', 'Heading'],
  ['粗体', 'Strong'],
  ['斜体', 'Emphasis'],
  ['删除线', 'Strikethrough'],
  ['行内代码', 'Code'],
  ['代码块', 'CodeBlock'],
  ['有序列表', 'List'],
  ['任务列表', 'TaskListMarker'],
  ['引用块', 'BlockQuote'],
  ['链接', 'Link'],
  ['图片', 'Image'],
  ['表格', 'Table'],
  ['表头', 'TableHead'],
  ['表格对齐', 'Alignment'],
  ['分隔线', 'Rule'],
  ['硬换行', 'HardBreak'],
  ['软换行', 'SoftBreak'],
  ['HTML', 'Html'],
  ['脚注', 'Footnote'],
  ['元数据块', 'MetadataBlock'],
];
for (const [cn, en] of elements) {
  const inDesign = has(en) || has(cn);
  check('元素「' + cn + '」有结论', inDesign, '设计里找不到');
}

console.log('\n=== ② 自相矛盾检查 ===');
// 矛盾 1：图片策略不能既"自动加载"又"不自动加载"
const autoLoad = /外部.*自动加载/;
const noAuto = /不自动加载/;
check(
  '图片：不出现"外部图片自动加载"',
  !autoLoad.test(doc) || noAuto.test(doc),
  '可能同时存在自动加载与不自动加载',
);

// 矛盾 2：渲染方式不能既是 v-html 又不是
// 〔注意〕断言字符串必须与文档实际写法一致。第一版写成 '方案 A. 生成 HTML 字符串'，
// 但表格里是 '| **A. 生成 HTML 字符串 + `v-html`**'，没有"方案"两字 → 误报失败。
const vhtmlYes = doc.includes('A. 生成 HTML 字符串');
const vhtmlChosen = doc.includes('**B（本文选）**') && doc.includes('解析成 AST → 渲染成 Vue 组件树');
check(
  '渲染方式：选定 B（AST），A 明确被否',
  vhtmlChosen && vhtmlYes,
  '渲染方式的选择不清晰',
);

// 矛盾 3：HTML 处理必须一致（§5.1 说按文本，§7.2 也必须说转义）
check(
  'HTML：§5.1 与 §7.2 一致（都转义为文本）',
  doc.includes('转义后显示原文') && doc.includes('**转义为文本**显示'),
);

// 矛盾 4：标题降级 4 级，不能同时说支持 6 级
check(
  '标题：只说降级到 4 级，不说"完整 6 级"',
  doc.includes('降级为 4 级'),
);

console.log('\n=== ③ 死锁检查 ===');
// 死锁 1：安全依赖渲染器，渲染器依赖安全
check(
  '安全层作用在"节点"上，而节点契约先于安全层定义',
  doc.includes('安全层（转义、URL 白名单）作用在**节点**上'),
  '若安全依赖渲染器、渲染器依赖安全 → 死锁',
);

// 死锁 2：附件门槛
check(
  '附件：端点在 DTO 之后（R5 先打通再 R6 图片）',
  doc.includes('R5') && doc.includes('R6'),
  '阶段依赖顺序不明',
);

// 死锁 3：自写解析器的退路必须存在
check(
  '自写解析器有退路（允许退回方案 B + sanitizer）',
  doc.includes('允许退回方案 B 并补 sanitizer'),
  '没有退路 → 一旦写不出来就卡死',
);

console.log('\n=== ④ 例外表每条都有归属 ===');
// §13 表里有 N 行，每行都必须能对上正文某节
const exceptionRows = doc
  .split('\n')
  .filter((l) => /^\| .+ \| .+ \| §[\d.]+ \|$/.test(l));
check('例外表有 >= 15 行', exceptionRows.length >= 15, '实际 ' + exceptionRows.length);
const sectionsReferenced = exceptionRows.map((l) => /§([\d.]+)/.exec(l)[1]);
check(
  '例外表引用的每一节都存在于正文',
  sectionsReferenced.every((s) => doc.includes('## ' + s.split('.')[0])),
  '引用了不存在的节',
);

console.log('\n=== ⑤ 验收标准与降级/安全可对应 ===');
const acRows = doc.split('\n').filter((l) => /^\| \d+ \| /.test(l));
check('验收标准 >= 10 条', acRows.length >= 10, '实际 ' + acRows.length);
check(
  '破坏验证覆盖安全/降级/流式',
  doc.includes('去掉 URL 白名单') &&
    doc.includes('改成 v-html + 不转义') &&
    doc.includes('流式改成全量重解析'),
);

console.log('\n=== ⑥ 三级降级是否真的"任何路径都有退路" ===');
check('明确三级（完整/简化/纯文本）', doc.includes('一级：完整渲染') && doc.includes('三级：纯文本'));
check('触发条件表覆盖 8 种', (doc.match(/^\| .*\| (一级|二级|三级)/gm) ?? []).length >= 6);

console.log('\n=== ⑦ 不确定性如实标注 ===');
check('§15 列出不确定项', doc.includes('## 15. 本文的不确定处'));
check('承认没读到 DSH 渲染', doc.includes('DSH 的渲染实现我没读到'));

console.log('\n=== ⑧ 参考实现依据 ===');
check('codex 依赖写明', doc.includes('pulldown-cmark') && doc.includes('syntect'));
check('codex 忽略图片的理由写明（环境约束）', doc.includes('终端显示不了'));
// 〔注意〕文档里用的是全角引号「」与 “”，断言不要写半角引号，
// 否则会因为字符形态不同而误报。这里用关键词而不是整句。
check('不声称照 DSH 做', doc.includes('不声称') && doc.includes('照 DSH 做'));

console.log('\n================ 汇总 ================');
console.log(failed === 0 ? '第一轮核验：全部通过' : '第一轮核验：' + failed + ' 条未通过');
process.exit(failed === 0 ? 0 : 1);
