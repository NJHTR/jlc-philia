const fs = require('fs');

/*
 * 核验 .loop/log 的完整性。
 *
 * 〔为什么需要这条〕
 * 目标明文要求产物包含 `.loop/log`。
 * 前面几轮我把记录都写进了设计文档，**没写回 .loop/log** ——
 * 那是真实的交付缺口。
 *
 * 这个脚本检查：日志文件的编号是否连续、每轮是否都有记录。
 */

const LOG_DIR = '.loop/log';
const files = fs.readdirSync(LOG_DIR).filter((f) => /^\d{3}-.*\.md$/.test(f));

const nums = files
  .map((f) => Number(f.slice(0, 3)))
  .sort((a, b) => a - b);

console.log('=== .loop/log 完整性 ===\n');
console.log(`日志文件数：${files.length}`);
console.log(`编号范围：${nums[0]} – ${nums[nums.length - 1]}`);

/* 找缺口 */
const gaps = [];
for (let i = nums[0]; i <= nums[nums.length - 1]; i += 1) {
  if (!nums.includes(i)) gaps.push(i);
}

if (gaps.length === 0) {
  console.log('缺口：无');
} else {
  console.log(`缺口（${gaps.length} 个）：${gaps.slice(0, 20).join(', ')}${gaps.length > 20 ? ' …' : ''}`);
}

/* 检查每个文件非空且有标题 */
let empty = 0;
let noTitle = 0;
for (const f of files) {
  const src = fs.readFileSync(LOG_DIR + '/' + f, 'utf8');
  if (src.trim().length < 50) empty += 1;
  if (!/^#\s/.test(src.trim())) noTitle += 1;
}

console.log(`空文件（< 50 字）：${empty}`);
console.log(`缺标题：${noTitle}`);

/*
 * 〔为什么缺口可以接受（如果存在）〕
 * 早期某些轮次可能是"调研/设计"轮，没写代码，所以没建日志。
 * 但**编号 140–153 必须都有** —— 那是本轮的补齐范围。
 */
/*
 * 〔已知的历史跳过〕
 * 这些编号**没有对应的轮次** —— 不是漏写，是那一轮不存在。
 *
 * 16: 早期 015（sandbox-blocked）与 017（auth）之间没有独立一轮。
 *     **不补空文件** —— 补一个凭空编的记录等于伪造。
 */
const KNOWN_SKIPPED = new Set([16]);

const required = [140, 141, 142, 143, 144, 145, 146, 147, 148, 149, 150, 151, 152, 153];
const missingRequired = required.filter((n) => !nums.includes(n));
console.log(`\n本轮补齐范围（140–153）缺失：${missingRequired.length === 0 ? '无' : missingRequired.join(', ')}`);

/*
 * 〔判据〕
 * 缺口必须**全在已知跳过集合里** —— 那才算完整。
 * 若出现新的缺口（不在 KNOWN_SKIPPED 里），那是真的漏了，要失败。
 */
const unknownGaps = gaps.filter((n) => !KNOWN_SKIPPED.has(n));
console.log(`\n已知跳过：${[...KNOWN_SKIPPED].join(', ')}（无对应轮次，不补）`);
console.log(`未知缺口：${unknownGaps.length === 0 ? '无' : unknownGaps.join(', ')}`);

const allOk = unknownGaps.length === 0 && empty === 0 && noTitle === 0 && missingRequired.length === 0;
console.log(`\n${allOk ? '✓ .loop/log 完整' : '✗ .loop/log 不完整'}`);
process.exit(allOk ? 0 : 1);
