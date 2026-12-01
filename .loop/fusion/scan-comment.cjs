const fs = require('fs');

// 扫描 Rust 源文件里「块注释内部提前出现结束标记」的问题。
//
// 为什么需要：我写的中文注释里常有 glob 模式（星号 + 斜杠），
// 其中的星号斜杠序列会提前关闭块注释，导致后续内容变成代码 -> 编译失败。
// 这个脚本找出所有「块注释内部出现结束标记但不是注释结尾」的位置。

const END = '*' + '/';
const START = '/' + '*';

const files = process.argv.slice(2);
if (files.length === 0) {
  console.log('用法: node scan-comment.cjs <file1.rs> [file2.rs ...]');
  process.exit(1);
}

let found = 0;

for (const file of files) {
  const text = fs.readFileSync(file, 'utf8');
  const lines = text.split('\n');

  let inBlock = false;
  let blockStart = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (!inBlock) {
      const s = line.indexOf(START);
      if (s >= 0) {
        const e = line.indexOf(END, s + 2);
        if (e < 0) {
          inBlock = true;
          blockStart = i + 1;
        }
      }
    } else {
      const e = line.indexOf(END);
      if (e >= 0) {
        inBlock = false;
        const after = line.slice(e + 2).trim();
        const before = line.slice(0, e);
        // 若结束标记前面紧跟着路径字符，且后面还有非注释内容，可疑
        const suspiciousBefore = /[*\w/\\]$/.test(before);
        const suspiciousAfter = after !== '' && !after.startsWith('//') && !after.startsWith('*');
        if (suspiciousBefore && suspiciousAfter) {
          console.log(`${file}:${i + 1}  ⚠ 块注释在可疑位置结束`);
          console.log(`    行内容: ${JSON.stringify(line)}`);
          console.log(`    结束标记之后: ${JSON.stringify(after)}`);
          found++;
        }
      }
    }
  }

  if (inBlock) {
    console.log(`${file}  ⚠ 块注释未闭合（从第 ${blockStart} 行开始）`);
    found++;
  }
}

// 额外：直接统计「块注释行内包含 END 但不是结尾」的行
for (const file of files) {
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  let inBlock = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!inBlock) {
      const s = line.indexOf(START);
      if (s >= 0 && line.indexOf(END, s + 2) < 0) inBlock = true;
    } else {
      const e = line.indexOf(END);
      if (e >= 0) {
        const stripped = line.trim();
        // 允许的形态：以 */ 结尾（可能前面有空格）
        if (!stripped.endsWith(END)) {
          console.log(`${file}:${i + 1}  ⚠ 块注释结束标记不在行尾`);
          console.log(`    行内容: ${JSON.stringify(line)}`);
          found++;
        }
        inBlock = false;
      }
    }
  }
}

console.log('');
console.log(found === 0 ? '✅ 未发现块注释问题' : `发现 ${found} 处可疑`);
process.exitCode = found > 0 ? 1 : 0;
