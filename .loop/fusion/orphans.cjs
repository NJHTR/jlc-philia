const fs = require('fs');
const path = require('path');

const DIR = 'local/src';
const files = fs.readdirSync(DIR).filter((f) => f.endsWith('.ts'));
const all = files.map((f) => f.replace(/\.ts$/, ''));

/* index.ts 实际导出的模块 */
const idx = fs.readFileSync(path.join(DIR, 'index.ts'), 'utf8').replace(/\r\n/g, '\n');
const exported = new Set();
{
  const re = /export \* from '\.\/([A-Za-z0-9_\-]+)\.js'/g;
  let m;
  while ((m = re.exec(idx))) exported.add(m[1]);
}

console.log('=== 模块总数: ' + all.length + ' | index 导出: ' + exported.size + ' ===\n');

const notExported = all.filter((m) => !exported.has(m) && m !== 'index');
console.log('--- 未被 index 导出的模块: ' + notExported.length + ' ---');
console.log(notExported.join('\n'));

/* 检查测试是否引用这些模块 */
console.log('\n=== 未导出模块在测试中的引用情况 ===');
const testDir = 'local/test';
const testFiles = fs.readdirSync(testDir).filter((f) => f.endsWith('.test.ts'));
const testSrc = {};
for (const f of testFiles) {
  testSrc[f] = fs.readFileSync(path.join(testDir, f), 'utf8').replace(/\r\n/g, '\n');
}

for (const m of notExported) {
  const users = testFiles.filter((f) => {
    const s = testSrc[f];
    return new RegExp('from\\s+\'\\.\\./src/' + m + '\\.js\'').test(s) ||
           new RegExp('from\\s+"\\.\\./src/' + m + '\\.js"').test(s) ||
           new RegExp('\\.\\./src/' + m + '\\.js').test(s);
  });
  const productionUsers = (() => {
    const out = [];
    for (const f of files) {
      const mod = f.replace(/\.ts$/, '');
      if (mod === m) continue;
      const s = fs.readFileSync(path.join(DIR, f), 'utf8').replace(/\r\n/g, '\n');
      if (new RegExp('from\\s+\'\\./' + m + '\\.js\'').test(s)) out.push(mod);
    }
    return out;
  })();
  console.log('  ' + m.padEnd(22) +
    ' 生产引用: ' + String(productionUsers.length).padStart(2) +
    '  测试引用: ' + String(users.length).padStart(2) +
    (productionUsers.length === 0 ? '  ★无生产引用' : ''));
}
