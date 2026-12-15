const fs = require('fs');
const path = require('path');

const DIR = 'local/src';
const files = fs.readdirSync(DIR).filter((f) => f.endsWith('.ts')).sort();

/* 解析每个文件的内部 import（./xxx.js） */
const deps = {};      // a -> [b...]
const importedBy = {}; // b -> [a...]
const lines = {};

for (const f of files) {
  const mod = f.replace(/\.ts$/, '');
  lines[mod] = fs.readFileSync(path.join(DIR, f), 'utf8').replace(/\r\n/g, '\n');
  deps[mod] = [];
  importedBy[mod] = importedBy[mod] || [];
}

for (const f of files) {
  const mod = f.replace(/\.ts$/, '');
  const src = lines[mod];
  const re = /(?:from\s+|import\s*\(\s*)['"]\.\/([A-Za-z0-9_\-]+)(?:\.js)?['"]/g;
  let m;
  const seen = new Set();
  while ((m = re.exec(src))) {
    const dep = m[1];
    if (!(dep in deps)) continue;      // 指向外部或不存在
    if (seen.has(dep)) continue;
    seen.add(dep);
    deps[mod].push(dep);
    importedBy[dep] = importedBy[dep] || [];
    importedBy[dep].push(mod);
  }
}

/* ---- 输出：基本统计 ---- */
console.log('=== 模块数: ' + files.length + ' ===\n');

const noDeps = files.map((f) => f.replace(/\.ts$/, '')).filter((m) => deps[m].length === 0);
const noUsers = files.map((f) => f.replace(/\.ts$/, '')).filter((m) => (importedBy[m] || []).length === 0);

console.log('--- 零依赖（最底层）: ' + noDeps.length + ' ---');
console.log(noDeps.join(', '));

console.log('\n--- 无被引用（叶子 / 只有入口用）: ' + noUsers.length + ' ---');
console.log(noUsers.join(', '));

/* ---- 输出：入度排行（被依赖越多越靠内核） ---- */
console.log('\n--- 入度排行（被依赖次数，越靠上越基础） ---');
const inRank = Object.keys(deps).map((m) => ({ m, n: (importedBy[m] || []).length }))
  .sort((a, b) => b.n - a.n);
for (const r of inRank.slice(0, 30)) {
  console.log('  ' + String(r.n).padStart(2) + '  ' + r.m);
}

/* ---- 输出：出度排行（依赖越多越顶层） ---- */
console.log('\n--- 出度排行（依赖别人次数，越靠上越顶层） ---');
const outRank = Object.keys(deps).map((m) => ({ m, n: deps[m].length }))
  .sort((a, b) => b.n - a.n);
for (const r of outRank.slice(0, 20)) {
  console.log('  ' + String(r.n).padStart(2) + '  ' + r.m);
}

/* ---- 环检测 ---- */
function findCycles() {
  const WHITE = 0, GRAY = 1, BLACK = 2;
  const color = {};
  Object.keys(deps).forEach((m) => (color[m] = WHITE));
  const stack = [];
  const cycles = [];

  function dfs(u) {
    color[u] = GRAY;
    stack.push(u);
    for (const v of deps[u]) {
      if (color[v] === GRAY) {
        const i = stack.indexOf(v);
        cycles.push(stack.slice(i).concat(v));
      } else if (color[v] === WHITE) {
        dfs(v);
      }
    }
    stack.pop();
    color[u] = BLACK;
  }
  Object.keys(deps).forEach((m) => { if (color[m] === WHITE) dfs(m); });
  return cycles;
}

const cycles = findCycles();
console.log('\n--- 循环依赖: ' + cycles.length + ' 处 ---');
for (const c of cycles.slice(0, 20)) console.log('  ' + c.join(' → '));

/* ---- 保存完整图，供后续分析 ---- */
fs.writeFileSync('.loop/fusion/.deps.json', JSON.stringify({ deps, importedBy }, null, 2), 'utf8');
console.log('\n[已保存 .loop/fusion/.deps.json]');
