const fs = require('fs');

/*
 * 审计：每个安全相关模块是否**真的有调用方**？
 *
 * 〔为什么做这个审计〕
 * 本会话累积发现 7+ 次「模块写了但没人调用」——
 * 那时测试全过，功能却完全没生效。
 *
 * 这是最后一道检查：列出所有导出，看有没有零调用方的。
 */

const SRC = 'local/src';
const files = fs.readdirSync(SRC).filter((f) => f.endsWith('.ts'));

const all = new Map();
for (const f of files) all.set(f, fs.readFileSync(SRC + '/' + f, 'utf8'));

/** 从源码里提取 export 的名字。 */
function exportsOf(src) {
  const names = new Set();
  const patterns = [
    /export\s+(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/g,
    /export\s+const\s+([A-Za-z_$][\w$]*)/g,
    /export\s+class\s+([A-Za-z_$][\w$]*)/g,
    /export\s+interface\s+([A-Za-z_$][\w$]*)/g,
    /export\s+type\s+([A-Za-z_$][\w$]*)/g,
  ];
  for (const re of patterns) {
    for (const m of src.matchAll(re)) names.add(m[1]);
  }
  return names;
}

/* 只审计"函数/常量"（接口与类型不需要调用方） */
function functionExportsOf(src) {
  const names = new Set();
  for (const re of [
    /export\s+(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/g,
    /export\s+const\s+([A-Za-z_$][\w$]*)/g,
    /export\s+class\s+([A-Za-z_$][\w$]*)/g,
  ]) {
    for (const m of src.matchAll(re)) names.add(m[1]);
  }
  return names;
}

/* 收集所有"调用方"：其它 src 文件 + 测试文件 */
const TEST = 'local/test';
const testFiles = fs.readdirSync(TEST).filter((f) => f.endsWith('.ts'));
const consumers = [];
for (const [f, src] of all) consumers.push({ name: f, src });
for (const f of testFiles) consumers.push({ name: 'test/' + f, src: fs.readFileSync(TEST + '/' + f, 'utf8') });

console.log('=== 安全模块调用方审计 ===\n');

/* 只审计这几个安全关键模块 */
const CRITICAL = [
  'file-fence.ts',
  'permission-check.ts',
  'pre-execute.ts',
  'network-policy.ts',
  'quota.ts',
  'manifest-gate.ts',
  'sandbox-diagnose.ts',
  'sandbox-doctor.ts',
  'sandbox-recon.ts',
  'sandbox-doctor-run.ts',
  'env-policy.ts',
  'violation.ts',
];

let total = 0;
let uncalled = 0;

for (const f of CRITICAL) {
  const src = all.get(f);
  if (src === undefined) {
    console.log(`(跳过 ${f}：不存在)`);
    continue;
  }
  const fns = functionExportsOf(src);
  const orphans = [];
  for (const fn of fns) {
    /* 在**其它**文件里找引用（含测试） */
    let used = false;
    for (const c of consumers) {
      if (c.name === f) continue;
      /* 用词边界找，避免子串误判 */
      const re = new RegExp(`\\b${fn.replace(/\$/g, '\\$')}\\b`);
      if (re.test(c.src)) { used = true; break; }
    }
    if (!used) orphans.push(fn);
    total += 1;
  }
  if (orphans.length > 0) {
    uncalled += orphans.length;
    console.log(`⚠️  ${f}`);
    for (const o of orphans) console.log(`      · ${o}  —— 没有任何外部引用`);
  } else {
    console.log(`✅ ${f}（${String(fns.size)} 个导出都有调用方）`);
  }
}

console.log('\n=== 汇总 ===');
console.log(`导出总数：${total}`);
console.log(`零调用方：${uncalled}`);
if (uncalled > 0) {
  console.log('\n〔这些要么该删，要么该接线〕');
  console.log('  「模块存在但没人调用」是本会话反复出现的问题类型 ——');
  console.log('  测试全过，功能却没生效。');
}
process.exit(uncalled === 0 ? 0 : 1);
