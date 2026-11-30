const fs = require('fs');

/*
 * 生成总体融合架构：把 27 个待补能力串成依赖图。
 *
 * 〔为什么先做这个〕
 * 如果逐项设计完才发现顺序不对，返工代价大。
 * 先出依赖图，再按拓扑序深入设计。
 */

const gaps = JSON.parse(fs.readFileSync('.loop/fusion/gaps-v2.json', 'utf8'));
const todo = gaps.rows.filter((r) => r.status !== 'yes');

/* 手工标注依赖（基于我读过的源码） */
const DEPS = {
  /* ACL 族 */
  A6: [], // 读白名单解析：无依赖（纯新模块）
  A7: ['A6'], // deny-read 增量状态：依赖解析结果
  A8: ['A1'], // grant 生命周期：依赖已有的授 ACE
  A9: [], // 互斥：无依赖
  A10: [], // reparse：无依赖
  A11: [], // owner 校验：无依赖
  A12: [], // 根目录：无依赖（但要 A10 的句柄）
  /* 策略族 */
  Y2: ['Y1'], // external-sandbox：依赖三模式
  Y3: ['Y1'], // network 字段：依赖策略结构
  /* WFP 族 */
  W1: ['Y3'], // WFP 引擎：依赖 network 策略字段
  W2: ['W1'], // 滤镜规格：依赖引擎
  W3: ['W1', 'W2'], // persistent：依赖滤镜
  /* 身份族 */
  I1: [], // 建账号：无依赖
  I2: ['I1'], // DPAPI：依赖账号记录
  I3: ['I1', 'I2'], // LogonUser：依赖账号+密码
  I4: ['I1'], // marker：依赖安装结果
  I5: ['I1'], // 隐藏：依赖账号存在
  I6: ['I3'], // retained logons：依赖登录会话
  /* setup/helper 族 */
  S1: ['I1'], // helper 查找：依赖安装产物
  S2: ['S1'], // singleflight：依赖 helper
  S4: ['S1'], // 错误上报：依赖 helper
  H1: ['S1'], // 物化：依赖 helper
  H2: ['H1'], // runner：依赖物化
  H3: ['H2'], // IPC：依赖 runner
  /* spawn 族 */
  P3: [], // 私有桌面：无依赖
  P4: [], // stdio 桥接：无依赖
  /* 卸载 */
  U1: ['I1', 'W1', 'S1'], // 卸载：依赖账号+防火墙+helper 全部存在
};

/* 检查依赖是否都可达 */
for (const [id, deps] of Object.entries(DEPS)) {
  for (const d of deps) {
    if (DEPS[d] === undefined && !gaps.rows.find((r) => r.id === d && r.status === 'yes')) {
      console.log(`⚠ ${id} 依赖 ${d}，但 ${d} 既不在待补清单也不在已完成清单`);
    }
  }
}

/* 计算拓扑层级 */
const level = {};
function depth(id, seen = new Set()) {
  if (level[id] !== undefined) return level[id];
  if (seen.has(id)) return 0; // 防环
  seen.add(id);
  const deps = DEPS[id] ?? [];
  if (deps.length === 0) { level[id] = 0; return 0; }
  const d = 1 + Math.max(...deps.map((x) => depth(x, new Set(seen))));
  level[id] = d;
  return d;
}
/*
 * 〔只对待补项分层〕
 * A1 / Y1 已经是 ✅，它们只作为"外部前置"出现在别人的 deps 里，
 * 本身不该进入层级表。
 */
const todoIds = new Set(todo.map((r) => r.id));
for (const id of Object.keys(DEPS)) {
  if (!todoIds.has(id)) continue;
  depth(id);
}

/* 按层级分组 */
const byLevel = new Map();
for (const [id, l] of Object.entries(level)) {
  if (!todoIds.has(id)) continue;
  if (!byLevel.has(l)) byLevel.set(l, []);
  byLevel.get(l).push(id);
}

const capOf = (id) => (gaps.rows.find((r) => r.id === id)?.cap ?? '').replace('★ ', '');
const statusOf = (id) => gaps.rows.find((r) => r.id === id)?.status ?? '?';

console.log('=== 融合架构：依赖分层 ===\n');
console.log(`待补能力: ${todo.length}`);
console.log(`有依赖标注: ${Object.keys(DEPS).length}\n`);

const LEVEL_META = {
  0: '无依赖 —— 可立即实现',
  1: '依赖第 0 层',
  2: '依赖第 1 层',
  3: '依赖第 2 层',
  4: '依赖第 3 层',
};

for (const l of [...byLevel.keys()].sort((a, b) => a - b)) {
  const ids = byLevel.get(l).sort();
  console.log(`\n【第 ${l} 层】${LEVEL_META[l] ?? ''}`);
  for (const id of ids) {
    const deps = DEPS[id] ?? [];
    const tag = statusOf(id) === 'partial' ? '◐' : '❌';
    const todoDeps = deps.filter((d) => todoIds.has(d));
    const doneDeps = deps.filter((d) => !todoIds.has(d));
    let depStr = '（无）';
    if (todoDeps.length > 0 && doneDeps.length > 0) depStr = `${todoDeps.join(',')}  已完成:${doneDeps.join(',')}`;
    else if (todoDeps.length > 0) depStr = todoDeps.join(',');
    else if (doneDeps.length > 0) depStr = `已完成:${doneDeps.join(',')}`;
    console.log(`  ${tag} ${id.padEnd(4)} ${capOf(id).slice(0, 40).padEnd(42)} ← ${depStr}`);
  }
}

/* 输出可执行的实现顺序 */
const order = [];
for (const l of [...byLevel.keys()].sort((a, b) => a - b)) {
  for (const id of byLevel.get(l).sort()) order.push(id);
}

console.log('\n' + '='.repeat(60));
console.log('实现顺序（拓扑序）：');
console.log('  ' + order.join(' → '));

fs.writeFileSync(
  '.loop/fusion/arch.json',
  JSON.stringify({ levels: Object.fromEntries(byLevel), deps: DEPS, order, level }, null, 2),
  'utf8',
);
console.log('\n写入 .loop/fusion/arch.json');
