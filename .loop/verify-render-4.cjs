/**
 * 第四轮核验：**依据审计**。
 *
 * 前三轮检查设计自身（覆盖度/一致性/盲区）。
 * 这一轮专查目标里的两条硬要求：
 *   ① 严格以 docs/ 为依据并注明章节
 *   ② 参考四个实现的实际做法并指出源码位置
 *
 * 同时做一件事：**核对文档里的每条依据是否真的存在于对应文件**。
 * 只写"§8.6"不算数，要能在那个文件里找到对应的章节标题。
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

console.log('=== ① docs/ 依据表存在且可核对 ===');

const docsFiles = fs.readdirSync('docs').filter((f) => f.endsWith('.md'));
check('docs/ 依据表存在', doc.includes('## 1.8 ★ docs/ 依据表'));

// 提取依据表里的 (文件名, 章节号)
const rows = doc
  .split('\n')
  .filter((l) => /^\| .+\| `agent-[a-z-]+\.md` \*\*§[\d.]+/.test(l));
check('依据表至少 10 行', rows.length >= 10, '实际 ' + rows.length);

let verified = 0;
const problems = [];
for (const row of rows) {
  const m = /`(agent-[a-z-]+\.md)` \*\*§([\d.]+)/.exec(row);
  if (!m) continue;
  const [, file, sec] = m;
  const p = path.join('docs', file);
  if (!fs.existsSync(p)) {
    problems.push(file + ' 不存在');
    continue;
  }
  const content = fs.readFileSync(p, 'utf8');
  /*
   * 〔第一版的错误〕正则写成 '^#{2,4}\s*' + sec + '\s'，
   * 但 docs 里的标题是 `## 3. 页面接入契约`——3 后面有个点，
   * 所以 `3\s` 匹配不上 `3.` → 误报"找不到 §3"。
   * 正确做法：允许编号后面跟点，再跟空白。
   */
  const anchored = sec.replace(/\./g, '\\.');
  const re = new RegExp('^#{2,4}\\s*' + anchored + '\\.?\\s', 'm');
  if (re.test(content)) verified += 1;
  else problems.push(file + ' 里找不到 §' + sec);
}
check(
  '依据表里每个章节号都能在对应 docs 文件里找到',
  problems.length === 0,
  problems.join('; '),
);
console.log('   可核对条目: ' + verified + ' / ' + rows.length);

console.log('\n=== ② 依据表的关键章节逐条抽验 ===');
const mustHave = [
  ['agent-collaboration-design.md', '8.6', '默认折叠'],
  ['agent-collaboration-design.md', '5.5', 'sha256 内容寻址'],
  ['agent-a2a-design.md', '6.3', '附件跨机'],
  ['agent-a2a-design.md', '7.1', '范围'],
  ['agent-a2a-design.md', '7.3', '出站过滤'],
  ['agent-page-paradigm.md', '3.1', '契约对象'],
  ['agent-collaboration-design.md', '10.1', '提示词工程'],
  ['agent-collaboration-design.md', '10.5', '确定性'],
];
for (const [file, sec, kw] of mustHave) {
  const content = fs.readFileSync(path.join('docs', file), 'utf8');
  const re = new RegExp('^#{2,4}\\s*' + sec.replace(/\./g, '\\.') + '\\s+(.*)$', 'm');
  const m = re.exec(content);
  check(
    file + ' §' + sec + '（' + kw + '）存在',
    m !== null,
    '找不到该章节',
  );
  if (m) console.log('     标题: ' + m[1].slice(0, 40));
}

console.log('\n=== ③ 源码位置引用：四个实现逐一交代 ===');
const probe = [
  ['Codex', 'tui/src/markdown_render.rs'],
  ['Codex 流式', 'markdown_stream.rs'],
  ['Codex 文本合并', 'markdown_text_merge.rs'],
  ['EasyCode', 'markdown_render.rs'],
  ['EasyCode 复制', 'markdown_copy.rs'],
  ['EasyCode 剪贴板 HTML', 'clipboard_html.rs'],
];
for (const [name, p] of probe) {
  check('引用了「' + name + '」的源码文件 ' + p, doc.includes(p), '设计里没有 ' + p);
}

console.log('\n=== ④ 诚实地承认 Claude Code 没有源码 ===');
check(
  '明确写了 claudeCode 目录不存在',
  doc.includes('没有这个目录') || doc.includes('本地没有这个目录'),
);
check(
  '明确不把 Claude Code 当依据',
  doc.includes('本文对 Claude Code 不做任何技术断言'),
);

console.log('\n=== ⑤ 源码里能验证的事实（实际打开文件核对）===');
const codexBase = 'C:/Users/NJHTR/IdeaProjects/codex/codex-rs/tui/src';
const easyBase = 'C:/Users/NJHTR/IdeaProjects/easyCode/easycode-rs/tui/src';

function exists(p) {
  return fs.existsSync(p);
}
check('codex markdown_render.rs 真实存在', exists(codexBase + '/markdown_render.rs'));
check('codex markdown_stream.rs 真实存在', exists(codexBase + '/markdown_stream.rs'));
check('easyCode markdown_copy.rs 真实存在', exists(easyBase + '/markdown_copy.rs'));
check('easyCode clipboard_html.rs 真实存在', exists(easyBase + '/clipboard_html.rs'));

// 核对引用的原文确实在文件里
const clipHtml = fs.readFileSync(easyBase + '/clipboard_html.rs', 'utf8');
check(
  'clipboard_html.rs 里确有 "Images render only their alt text"',
  clipHtml.includes('Images render only'),
);
check(
  'clipboard_html.rs 里确有 "Raw HTML is escaped"',
  clipHtml.includes('Raw HTML is escaped'),
);
const stream = fs.readFileSync(codexBase + '/markdown_stream.rs', 'utf8');
check(
  'markdown_stream.rs 里确有 "newline boundaries"',
  stream.includes('newline boundaries'),
);
check(
  'markdown_stream.rs 里确有 "width changes can re-render"',
  stream.includes('width changes can re-render'),
);

console.log('\n=== ⑥ 复制路径（上一版缺口）是否补齐 ===');
check('新增 §6.8 复制', doc.includes('### 6.8 复制'));
check('三种复制模式都有', doc.includes('**Markdown**') && doc.includes('**HTML**') && doc.includes('**纯文本**'));
check('图片导出只带 alt 的理由写了', doc.includes('图片只带 alt'));
check('复制需要保留原始源码（§9 前置约束）', doc.includes('这一条是 §9.2 的前置约束'));

console.log('\n=== ⑦ 与 docs 冲突检查 ===');
// 设计里如果有"保存对话内容到结构化字段"的主张，就与 §12.1 冲突
check(
  '没有主张"把消息内容存进结构化字段"（与协作 §12.1 冲突）',
  !/存进数据库|结构化字段存储/.test(doc),
);
// 设计里如果主张"渲染层做权限判断"，与 §10.5 冲突
check(
  '没有主张"渲染层判断权限"（与协作 §10.5 冲突）',
  !/渲染层.{0,10}权限判断/.test(doc),
);

console.log('\n================ 汇总 ================');
console.log(failed === 0 ? '第四轮核验：全部通过' : '第四轮核验：' + failed + ' 条未通过');
process.exit(failed === 0 ? 0 : 1);
