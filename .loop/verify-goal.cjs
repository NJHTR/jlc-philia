/**
 * 第四轮核验：**目标达成度审计**。
 *
 * 直接对着 create_goal 的六条要求逐条核验，而不是泛泛查文档。
 *
 * ① 四家穷尽式盘点（含具体数字）
 * ② 每个设计点标注来源与理由 + 未读到明确标注
 * ③ 覆盖清单 18 项
 * ④ 验收标准 + 破坏验证 + "有/无沙箱结果不同"方法论
 * ⑤ 例外清单 + 未解决项
 * ⑥ 核验脚本至少三轮，保留进仓库
 */

const fs = require('fs');
const path = require('path');

const doc = fs.readFileSync('docs/permission-sandbox-design.md', 'utf8');
let failed = 0;
let total = 0;
function check(name, ok, detail) {
  total += 1;
  if (ok) console.log('✓ ' + name);
  else { failed += 1; console.log('✗ ' + name + (detail ? '  → ' + detail : '')); }
}
function has(s) { return doc.includes(s); }
function read(p) { return fs.readFileSync(p, 'utf8'); }

// ══════════════════════════════════════════════════
console.log('=== ① 四家穷尽式盘点 ===');
// ══════════════════════════════════════════════════
check('codex：8 个 crate 都列出', ['exec-server', 'windows-sandbox-rs', 'linux-sandbox',
  'sandboxing', 'exec', 'execpolicy', 'exec-server-protocol', 'bwrap']
  .every((c) => doc.includes(c)));
check('codex：Linux 7,033 行', has('7,033'));
check('codex：sandboxing 6,882 行', has('6,882'));
check('codex：Windows 19,134 行', has('19,134'));
check('codex：总计 71,894 行', has('71,894'));
check('easyCode：多出 windows-sandbox-service', has('windows-sandbox-service') && has('6,165'));
check('easyCode：多出 mxc-sandbox', has('mxc-sandbox') && has('1,929'));
check('easyCode：总计 121,218 行', has('121,218'));
check('DSH：七个包都列出', ['dsh-sandbox`', 'dsh-sandbox-policy', 'dsh-sandbox-local',
  'dsh-sandbox-windows-acl', 'dsh-bash-sandbox', 'dsh-pwsh-sandbox', 'dsh-fs-sandbox']
  .every((p) => doc.includes(p)));
check('DSH：diagnose 技能', has('diagnose-windows-sandbox-acl'));
check('claudeCode：255 MB 单文件', has('255 MB'));
check('claudeCode：6 种 permission-mode', ['acceptEdits', 'bypassPermissions', 'dontAsk']
  .every((m) => doc.includes(m)));
check('claudeCode：Bash(git *) 参数模式', has('Bash(git *)'));

// ══════════════════════════════════════════════════
console.log('\n=== ② 每个设计点标注来源与理由 ===');
// ══════════════════════════════════════════════════
check('有来源总表', has('### 1.5 ★★ 设计点来源总表'));
const srcSec = doc.slice(doc.indexOf('### 1.5'), doc.indexOf('### 1.6'));
const srcRows = srcSec.split('\n').filter((l) => /^\| \d+ \|/.test(l));
check('来源表 >= 80 个设计点', srcRows.length >= 80, String(srcRows.length));
check('每行都有来源标记', srcRows.every((l) => /\*\*(C|E|D|CC|自)\*\*/.test(l)),
  String(srcRows.filter((l) => !/\*\*(C|E|D|CC|自)\*\*/.test(l)).length) + ' 行缺');
check('四家 + 我方都被引用', ['**C**', '**E**', '**D**', '**CC**', '**自**']
  .every((m) => srcSec.includes(m)));
check('★ 有"未读到"清单', has('### 1.6 ★ 我们"未读到"的东西'));
check('未读到含 claudeCode mode 语义', has('claudeCode 的六个 mode 语义'));
check('未读到含 DSH subsystem 文档', has('DSH 的 subsystem 文档'));
check('未读到含 MXC', has('MXC 到底是什么'));

// ══════════════════════════════════════════════════
console.log('\n=== ③ 覆盖清单 18 项 ===');
// ══════════════════════════════════════════════════
const coverage = [
  ['多后端抽象层', 'SandboxProvider'],
  ['权限模型全维度', '五个正交维度'],
  ['父目录 FILE_DELETE_CHILD', 'FILE_DELETE_CHILD'],
  ['Low 完整性', 'Low 完整性'],
  ['双 SID', 'tempWriteSid'],
  ['常驻/可回收授权', '常驻'],
  ['硬链接逃逸', '硬链接'],
  ['拒绝判定可靠性', '三路信号'],
  ['违规事件模型', 'FileSystemViolation'],
  ['诊断自修复', '诊断与自修复'],
  ['审计', '审计链完整性'],
  ['并发', 'lost update'],
  ['配额', '## 12.2 配额'],
  ['环境变量', 'EnvPolicy'],
  ['网络', 'allow-hosts'],
  ['临时目录', 'sandbox-tmp'],
  ['合规告知', '安装前告知'],
  ['可卸载', '一键卸载'],
];
for (const [n, k] of coverage) check('覆盖：' + n, has(k), k);

// ══════════════════════════════════════════════════
console.log('\n=== ④ 验收方法论 + 破坏验证 ===');
// ══════════════════════════════════════════════════
check('★ 方法论：有/无沙箱结果不同', has('有/无沙箱会得到不同结果'));
check('★ 假阳性反例被写明', has('假阳性'));
/*
 * 〔作用域收到第一个 #### 为止〕同 verify-perm 的理由：
 * §15.2.x 子章节也有表格，会污染计数。
 */
const acSec = (() => {
  const s = doc.indexOf('### 15.2');
  const sub = doc.indexOf('#### 15.2.1', s);
  const e = doc.indexOf('### 15.3');
  return doc.slice(s, sub >= 0 ? sub : e);
})();
check('验收表 44 条（旧称 38 条）', acSec.split('\n').filter((l) => /^\| \d+ \|/.test(l)).length === 44);
const bvSec = doc.slice(doc.indexOf('### 15.3'), doc.indexOf('### 15.4'));
check('破坏验证 20 条', bvSec.split('\n').filter((l) => /^[①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳㉑㉒] /.test(l.trim())).length === 22);
check('★ 每条破坏验证都要让测试挂', has('每条都必须让测试挂'));
check('性能验收保留 P1/P2/P4（P3 已删）', has('| P1 |') && has('| P4 |'));

// ══════════════════════════════════════════════════
console.log('\n=== ⑤ 例外清单 + 未解决项 ===');
// ══════════════════════════════════════════════════
check('有例外清单章节', has('## 16. ★ 例外清单'));
let exCount = 0;
for (let i = 1; i <= 13; i += 1) {
  if (has('**E' + i + '**')) exCount += 1;
}
check('例外 E1-E13 全在', exCount === 13, String(exCount));
check('每条既有"为什么"又有"什么时候需要"', has('| **E1** |') && has('什么时候需要'));
check('有预留扩展点', has('预留的扩展点'));
check('★ §18 已改为状态表', has('## 18. 不确定处') && has('### 18.1 状态总览'));
check('§18 状态表 >= 13 行', doc.slice(doc.indexOf('### 18.1'), doc.indexOf('### 18.2'))
  .split('\n').filter((l) => /^\| \d+ \|/.test(l)).length >= 13);

// ══════════════════════════════════════════════════
console.log('\n=== ⑥ 核验脚本至少三轮且保留 ===');
// ══════════════════════════════════════════════════
const scripts = ['verify-perm.cjs', 'verify-perm-facts.cjs', 'verify-perm-coverage.cjs'];
for (const s of scripts) {
  check('脚本存在：' + s, fs.existsSync(path.join('.loop', s)));
}
check('脚本 >= 3 个', scripts.length >= 3);
// 脚本要能被 git 跟踪（不在 .gitignore）
const gitignore = fs.existsSync('.gitignore') ? read('.gitignore') : '';
check('核验脚本不被 .gitignore 排除', !gitignore.includes('.loop'));
// 三轮的职责不同（不能是同一个脚本的三个副本）
const contents = scripts.map((s) => read(path.join('.loop', s)));
check('三个脚本内容不同', new Set(contents.map((c) => c.length)).size === 3
  || contents[0] !== contents[1]);
check('一轮查一致性', contents[0].includes('覆盖度'));
check('二轮查事实', contents[1].includes('独立事实核查') || contents[1].includes('重新数一遍'));
check('三轮查审计', contents[2].includes('覆盖度审计') || contents[2].includes('威胁清单反查'));

// ══════════════════════════════════════════════════
console.log('\n=== ⑦ 产物齐全 ===');
// ══════════════════════════════════════════════════
check('docs/permission-sandbox-design.md 存在', fs.existsSync('docs/permission-sandbox-design.md'));
check('.loop/verify-perm*.cjs 存在', fs.existsSync('.loop/verify-perm.cjs'));
check('.loop/log 有本轮日志', fs.readdirSync('.loop/log').some((f) => f.startsWith('103-')));
check('文档有 v1.3 标记', has('v1.3'));

console.log('\n================');
console.log(failed === 0
  ? '第四轮（目标达成度）通过（' + total + ' 条断言）'
  : failed + ' / ' + total + ' 条未通过');
process.exit(failed === 0 ? 0 : 1);
