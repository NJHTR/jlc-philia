#!/usr/bin/env node
/**
 * 设计 loop 核验：检查 .loop/fusion/design/*.md 是否满足「源码级、有出处」标准。
 *
 * 〔判据（用户要求"不要猜测要精确"）〕
 * 每个设计文档必须：
 *   1. 有来源标注：`文件:行号` 形式的引用
 *   2. 有「证据清单」段，逐项列出处
 *   3. INCONCLUSIVE 项要么为空，要么明确列出并说明为什么推不出
 *   4. 有取舍说明（照谁 / 为什么）
 */

const fs = require('fs');
const path = require('path');

const DESIGN_DIR = '.loop/fusion/design';
const STATE = '.loop/fusion/state.json';

if (!fs.existsSync(DESIGN_DIR)) {
  console.log('✗ 设计目录不存在:', DESIGN_DIR);
  process.exit(1);
}

const files = fs.readdirSync(DESIGN_DIR).filter((f) => f.endsWith('.md'));

console.log('=== 设计 loop 核验 ===\n');
console.log(`设计文档数: ${files.length}\n`);

let pass = 0;
let fail = 0;
const problems = [];

for (const f of files) {
  const src = fs.readFileSync(path.join(DESIGN_DIR, f), 'utf8');
  const id = f.replace(/\.md$/, '');
  const issues = [];

  /* ① 必须有 file:line 形式的源码出处 */
  const fileLineRefs = src.match(/[\w./-]+\.(rs|ts|md):\d+/g) ?? [];
  if (fileLineRefs.length < 2) {
    issues.push(`源码出处不足（只有 ${fileLineRefs.length} 处 file:line）`);
  }

  /* ② 必须有「证据清单」段 */
  if (!/证据清单|## 五、证据/.test(src)) {
    issues.push('缺「证据清单」段');
  }

  /* ③ 必须有取舍说明 */
  if (!/取舍/.test(src)) {
    issues.push('缺取舍说明');
  }

  /* ④ INCONCLUSIVE 必须显式处理 */
  const hasIncSection = /未解|INCONCLUSIVE/.test(src);
  if (!hasIncSection) {
    issues.push('没有「未解/INCONCLUSIVE」段（应显式说明无未解）');
  }

  /* ⑤ 必须有我方现状描述 */
  if (!/我方|我们/.test(src)) {
    issues.push('缺「我方现状」说明');
  }

  if (issues.length === 0) {
    console.log(`✅ ${id}  (出处 ${fileLineRefs.length} 处)`);
    pass += 1;
  } else {
    console.log(`❌ ${id}`);
    for (const i of issues) console.log(`     · ${i}`);
    fail += 1;
    problems.push({ id, issues });
  }
}

/* 和 state.json 对账 */
let stateOk = true;
if (fs.existsSync(STATE)) {
  const st = JSON.parse(fs.readFileSync(STATE, 'utf8'));
  const designed = new Set(st.capabilities?.designed ?? []);
  const onDisk = new Set(files.map((f) => f.replace(/\.md$/, '')));
  const inStateNotDisk = [...designed].filter((d) => !onDisk.has(d));
  const onDiskNotState = [...onDisk].filter((d) => !designed.has(d));
  if (inStateNotDisk.length > 0) {
    console.log(`\n⚠ state.json 说已设计但磁盘上没有: ${inStateNotDisk.join(', ')}`);
    stateOk = false;
  }
  if (onDiskNotState.length > 0) {
    console.log(`\n⚠ 磁盘上有设计但 state.json 未记: ${onDiskNotState.join(', ')}`);
    stateOk = false;
  }
}

console.log('\n' + '='.repeat(50));
console.log(`通过 ${pass} / 失败 ${fail}`);
console.log(`状态对账: ${stateOk ? '一致' : '不一致'}`);
process.exit(fail === 0 && stateOk ? 0 : 1);
