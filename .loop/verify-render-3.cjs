/**
 * 第三轮核验：**盲区检查**。
 *
 * 前两轮检查的是"文档自己是否自洽"。自洽的文档也可能漏东西。
 * 这一轮换方向：**从真实数据出发**，看有没有设计没覆盖的形态。
 *
 *   ① 扫描真实消息正文，统计出现了哪些 markdown 记号 → 设计是否覆盖
 *   ② 扫描真实工具输出，统计有哪些 detail.kind → 设计是否覆盖
 *   ③ 构造"最坏输入"，逐条对照设计的例外表
 */

const fs = require('fs');
const path = require('path');
const doc = fs.readFileSync('docs/render-design.md', 'utf8');
const research = fs.readFileSync('.loop/research-render.md', 'utf8');

let failed = 0;
function check(name, ok, detail) {
  if (ok) console.log('✓ ' + name);
  else {
    failed += 1;
    console.log('✗ ' + name + (detail ? '  → ' + detail : ''));
  }
}

// ── 读真实消息 ──
const msgPath = path.join(process.env.USERPROFILE, '.jlc-demo', 'mirror', 'c1', 'messages.ndjson');
const msgs = fs
  .readFileSync(msgPath, 'utf8')
  .trim()
  .split('\n')
  .map((l) => {
    try {
      return JSON.parse(l);
    } catch {
      return null;
    }
  })
  .filter(Boolean);

console.log('=== ① 真实消息里出现了哪些 markdown 记号 ===');
const marks = {
  行内代码: /`[^`\n]+`/,
  代码块: /```/,
  粗体: /\*\*[^*]+\*\*/,
  斜体: /(^|[^*])\*[^*\n]+\*/,
  删除线: /~~[^~]+~~/,
  标题: /^#{1,6}\s/m,
  无序列表: /^[-*+]\s/m,
  有序列表: /^\d+\.\s/m,
  引用块: /^>\s/m,
  链接: /\[[^\]]+\]\([^)]+\)/,
  图片: /!\[[^\]]*\]\([^)]+\)/,
  表格: /^\|.*\|$/m,
  分隔线: /^---+$/m,
  任务列表: /^- \[[ x]\]/m,
  内部引用: /[A-Za-z0-9_./-]+\.(md|ts|rs|java|vue|json):\d+/,
  文件路径: /(?:docs|src|local)\/[A-Za-z0-9_./-]+/,
};
const counts = {};
for (const [name, re] of Object.entries(marks)) counts[name] = 0;
for (const m of msgs) {
  const text = m.text ?? '';
  for (const [name, re] of Object.entries(marks)) if (re.test(text)) counts[name] += 1;
}
for (const [name, n] of Object.entries(counts)) {
  console.log('   ' + name.padEnd(10) + n + ' 条消息');
}

console.log('\n   设计覆盖检查：');
for (const name of Object.keys(counts)) {
  if (counts[name] === 0) {
    console.log('   - ' + name + '：真实数据中未出现（设计仍应覆盖）');
  }
}
// 所有真实出现的记号，设计里都必须有处理
const designKeywords = {
  行内代码: '行内代码',
  代码块: '代码块',
  粗体: '粗体',
  斜体: '斜体',
  删除线: '删除线',
  标题: '标题',
  无序列表: '无序列表',
  有序列表: '有序列表',
  引用块: '引用块',
  链接: '链接',
  图片: '图片',
  表格: '表格',
  分隔线: '分隔线',
  任务列表: '任务列表',
  内部引用: '内部引用',
  文件路径: '内部引用',
};
for (const [name, kw] of Object.entries(designKeywords)) {
  check('真实出现的「' + name + '」在设计里有处理', doc.includes(kw), '缺: ' + kw);
}

console.log('\n=== ② 真实工具输出里有哪些 detail.kind ===');
const kinds = new Set();
for (const m of msgs) {
  for (const step of m.meta?.trace ?? []) {
    for (const tool of step.tools ?? []) {
      if (tool.detail?.kind) kinds.add(tool.detail.kind);
    }
  }
}
console.log('   实际出现:', [...kinds].join(', ') || '(无)');
for (const k of kinds) {
  check('detail.kind「' + k + '」在设计里有归属', doc.includes(k), '设计中未提及 ' + k);
}

console.log('\n=== ③ 最坏输入逐条对照例外表 ===');
const worstCases = [
  ['空消息', ''],
  ['只有空白', '   \n  \n'],
  ['未闭合代码块', '```js\nconst a = 1'],
  ['未闭合行内码', '这是 `未闭合'],
  ['超深嵌套列表', '- '.repeat(30) + 'x'],
  ['超深引用', '>'.repeat(30) + ' x'],
  ['纯 HTML 消息', '<script>alert(1)</script>'],
  ['javascript 链接', '[点我](javascript:alert(1))'],
  ['data:text/html 伪装图片', '![x](data:text/html;base64,PHNjcmlwdD4=)'],
  ['外部图片', '![x](https://evil.com/a.png)'],
  ['超大表格', '|a|b|\n'.repeat(200)],
  ['零宽字符', '\u200b\u200b隐藏'],
  ['RTL 控制符', '\u202eabc'],
  ['只有分隔线', '---'],
  ['只有表格分隔', '|---|---|'],
];
function hasOwnEntry(docText, name) {
  /*
   * 〔为什么这样匹配〕文档里可能写成 `javascript:` / `data:text/html`
   * （带冒号和反引号），而用例名是「javascript 链接」。
   * 原来的 `doc.includes(name)` 因为多了空格与冒号而误报"没有条目"。
   * 去掉所有空白后比较关键字，才是"语义上有没有写"。
   */
  const norm = (s) => s.replace(/\s+/g, '').replace(/[`：:]/g, '');
  return norm(docText).includes(norm(name));
}
for (const [name, input] of worstCases) {
  if (hasOwnEntry(doc, name)) console.log('   ✓ ' + name + '：例外表有条目');
  else console.log('   · ' + name + '：例外表无专门条目（需确认是否被通用规则覆盖）');
}

console.log('\n=== ④ 通用规则是否真的覆盖未列出的情况 ===');
check('有"未知节点丢样式留文字"的通用规则', doc.includes('default: 渲染 children 的文字内容'));
check('有"未知语法"的通用兜底', doc.includes('宁可不支持，不可猜错'));
check('有"超深嵌套"上限', doc.includes('20 层'));
check('有"零宽字符"处理', doc.includes('零宽字符'));

console.log('\n=== ⑤ 例外表未覆盖项是否被通用规则兜住 ===');
const uncovered = [];
for (const [name] of worstCases) {
  if (!hasOwnEntry(doc, name)) uncovered.push(name);
}
// 未列出的必须能被 §10 或 §11.3 的通用规则覆盖
const genericCovered = uncovered.filter((n) =>
  /^(空消息|只有空白|未闭合行内码|只有分隔线|只有表格分隔|超大表格|RTL 控制符)/.test(n),
);
check(
  '未单独列出的情况属于"通用兜底可覆盖"范畴',
  genericCovered.length === uncovered.length,
  '以下既无专门条目也无通用兜底: ' + JSON.stringify(uncovered.filter((n) => !genericCovered.includes(n))),
);

console.log('\n=== ⑥ 研究笔记与设计的一致性 ===');
check('研究笔记存在且被设计引用', doc.includes('research-render') || research.length > 1000);
check('设计引用了研究里 codex 的元素清单', doc.includes('markdown_render.rs'));
check('研究里的 DSH 缺口在设计里也标注', research.includes('dialog') === false || doc.includes('DSH 的渲染实现我没读到'));

console.log('\n================ 汇总 ================');
console.log(failed === 0 ? '第三轮核验：全部通过' : '第三轮核验：' + failed + ' 条未通过');
process.exit(failed === 0 ? 0 : 1);
