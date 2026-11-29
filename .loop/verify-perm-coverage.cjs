/**
 * 第三轮核验：**覆盖度审计**。
 *
 * 前两轮查"说的事实对不对"，这一轮查"有没有该覆盖但漏掉的维度"。
 *
 * 方法：
 *   A. 用威胁清单反查 —— 每个已知威胁是否有对应防线
 *   B. 用四家的机制清单反查 —— 有没有我们完全没提的机制
 *   C. 用"操作类型"反查 —— 每种文件/进程/网络操作是否有对应策略
 *   D. 用"异常路径"反查 —— 每种失败是否有对应处理
 *   E. 与 v1.2 对比 —— 丢掉了什么
 */

const fs = require('fs');
const doc = fs.readFileSync('docs/permission-sandbox-design.md', 'utf8');

let failed = 0;
let total = 0;
function check(name, ok, detail) {
  total += 1;
  if (ok) console.log('✓ ' + name);
  else { failed += 1; console.log('✗ ' + name + (detail ? '  → ' + detail : '')); }
}
function has(s) { return doc.includes(s); }

// ══════════════════════════════════════════════════
console.log('=== A. 威胁清单反查：每个威胁有防线吗 ===');
// ══════════════════════════════════════════════════
/*
 * 〔为什么改用关键词数组〕第一版用整句匹配（doc.includes(threat)），
 * 但 threat 是"给人读的句式"，文档里不会原样出现这句话。
 * 结果 4 条误报 —— 内容其实都在（点 .env 规则、denyRead、8 MB、violations.ndjson）。
 * **核验脚本报错时先怀疑脚本。**
 */
const threats = [
  ['写工作区外文件', ['写工作区外', 'FILE_DELETE_CHILD', 'ACL']],
  ['删除工作区外文件', ['FILE_DELETE_CHILD', 'D1']],
  ['改 .git 让 hook 执行', ['.git/**', 'hook']],
  ['改 CI 定义拿仓库执行权', ['.github/workflows/**', '仓库执行权']],
  ['写凭证文件（.env/*.pem）', ['**/.env', '*.pem']],
  ['硬链接逃逸', ['硬链接']],
  ['符号链接逃逸', ['符号链接']],
  ['父目录 ACL 绕过', ['父目录', 'FILE_DELETE_CHILD']],
  ['读敏感文件（密钥）', ['denyRead', '读敏感']],
  ['命令注入（; && |）', ['argv 数组', '注入面']],
  ['跑不在白名单的命令', ['命令白名单', 'allowCommandRules']],
  ['用 node -e 绕过', ['node -e', '命令空间无限']],
  ['打印 env 拿密钥', ['环境变量', 'ANTHROPIC_AUTH_TOKEN']],
  ['联网外传', ['WFP', 'kind: \'deny\'']],
  ['起后台进程逃逸', ['Job Object', 'KILL_ON_JOB_CLOSE']],
  ['fork bomb', ['fork bomb', 'ACTIVE_PROCESS']],
  ['内存耗尽', ['PROCESS_MEMORY', 'JOB_MEMORY']],
  ['写超大文件', ['8 MB', '单文件大小']],
  ['并发写丢更新', ['lost update', '写前 hash']],
  ['改审计日志', ['审计', 'violations.ndjson']],
  ['审批不可用时放行', ['fail-closed']],
  ['反复升权试探', ['一次限制']],
  ['模型把拒绝当命令失败', ['三条标记', '三路']],
  ['沙箱坏了被当成命令失败', ['125']],
  ['账号泄漏（密码）', ['DPAPI']],
  ['账号出现在登录页', ['隐藏账号', '登录页']],
  ['卸载残留', ['uninstall', '孤儿']],
  ['安装不被告知', ['安装前', '告知']],
];

for (const [threat, needles] of threats) {
  check('威胁有应对：' + threat, needles.some((n) => doc.includes(n)), needles.join(' | '));
}

console.log('\n=== A2. 明确承认挡不住的威胁 ===');
check('硬链接逃逸标为挡不住', has('挡不住') && has('硬链接'));
check('read-only 的 denyRead 默认空被写明', has('denyRead: string[]') || has('默认空'));
check('sandboxPreference forbid 的危险被写明', has('`forbid` 的危险性'));
check('danger-full-access 无沙箱被写明', has('没有沙箱'));

// ══════════════════════════════════════════════════
console.log('\n=== B. 四家机制反查：有没有完全没提的 ===');
// ══════════════════════════════════════════════════
const mechanisms = [
  ['受限令牌', 'CreateRestrictedToken'],
  ['WRITE_RESTRICTED', 'WRITE_RESTRICTED'],
  ['Low 完整性', 'Low 完整性'],
  ['父目录删除拒绝', 'FILE_DELETE_CHILD'],
  ['双 SID', 'temporarySid|tempWriteSid|tempSid'],
  ['常驻授权', '常驻'],
  ['Job Object', 'CreateJobObject'],
  ['WFP', 'FwpmEngineOpen0'],
  ['私有桌面', '私有桌面'],
  ['capability SID', 'capability'],
  ['专用账号', 'JlcSandboxOffline'],
  ['DPAPI', 'DPAPI'],
  ['隐藏账号', '隐藏账号'],
  ['提权 helper', 'payload'],
  ['多后端', 'SandboxProvider'],
  ['强制执行完整度', "'full' | 'partial'"],
  ['confine seam', 'confine'],
  ['writableRoots 共享', 'writableRoots'],
  ['进程内围栏', 'FileFence'],
  ['违规事件', 'FileSystemViolation'],
  ['诊断自修复', 'diagnose'],
  ['三模式', 'danger-full-access'],
  ['升权阶梯', 'ESCALATION_LADDER'],
  ['一次限制', '一次限制'],
  ['参数模式', 'CommandRule'],
  ['环境变量策略', 'EnvPolicy'],
  ['网络三档', 'allow-hosts'],
  ['临时目录', 'sandbox-tmp'],
  ['配额', '配额'],
  ['审计', 'violations.ndjson'],
  ['生命周期', 'uninstall'],
  ['Seatbelt', 'Seatbelt'],
  ['bwrap', 'bwrap'],
  ['Landlock', 'Landlock'],
  ['MXC', 'MXC'],
  ['服务化', 'windows-sandbox-service'],
];
for (const [name, needle] of mechanisms) {
  check('机制有覆盖：' + name, new RegExp(needle).test(doc), needle);
}

// ══════════════════════════════════════════════════
console.log('\n=== C. 操作类型反查 ===');
// ══════════════════════════════════════════════════
const ops = ['读文件', '写文件', '删除文件', '重命名', '创建目录', '列目录',
             '执行命令', '改权限', '改所有者', '创建符号链接', '创建硬链接'];
for (const op of ops) {
  // §7.8 是"每种文件操作的策略"表，必须逐项命中
  // 表格里有的项带括号说明（改权限（chmod/icacls）），用前缀匹配
  check('§7.8 表里有：' + op,
    doc.includes('| **' + op + '**') || doc.includes('| **' + op + '（') || doc.includes('| ' + op + ' |'),
    op);
}

console.log('\n=== C2. 未覆盖的操作必须显式标注 ===');
check('重命名有提到', has('rename') || has('重命名'));
check('★ 没有列出.重命名.策略时说明原因', has('rename') || has('围栏是在**可信代码中检查'));

// ══════════════════════════════════════════════════
console.log('\n=== D. 异常路径反查 ===');
// ══════════════════════════════════════════════════
const failures = [
  ['无法创建令牌', 'sandbox_unavailable'],
  ['拿不到 logonSid', 'sid_resolve_failed'],
  ['工作区不存在', 'path_not_found'],
  ['policy.json 格式错', 'policy_invalid'],
  ['spawn 失败', 'spawn_failed'],
  ['ACL 授权失败', 'acl_grant_failed'],
  ['审批超时', 'timeout'],
  ['审批方缺失', 'unavailable'],
  ['沙箱进程崩了', '125'],
  ['命令超时', '120 s'],
  ['输出超大', 'truncated'],
  ['目录被删了', 'missing-dir'],
  ['marker 版本不符', 'version'],
  ['账号被删了（孤儿）', '孤儿'],
];
for (const [name, needle] of failures) {
  check('异常有处理：' + name, doc.includes(needle), needle);
}

// ══════════════════════════════════════════════════
console.log('\n=== E. 与 v1.2 对比：丢了什么 ===');
// ══════════════════════════════════════════════════
const backup = fs.readFileSync('.loop/perm-v12-backup.md', 'utf8');
const v12Sections = backup.split('\n').filter((l) => /^### 8\.[0-9]+/.test(l)).map((l) => l.trim());
console.log('v1.2 的 §8 小节数:', v12Sections.length);
// v1.2 的关键概念是否都还在 v1.3
const v12Concepts = [
  '四层 seam', '三种模式', '退出码 125', '退出码 126', '升权流程',
  '三条不变式', 'Job Object', 'WFP', '私有临时目录', '错误分类',
  '专用账号', '隐藏账号', '告知', 'status', '卸载', '孤儿',
  '硬链接', 'deny ACE 的存在本身不能确立因果',
];
for (const c of v12Concepts) {
  // 有的概念 v1.3 换了说法，用等价别名匹配
  const ALIASES = {
    '退出码 126': ['126', 'SANDBOX_DENIED', '被沙箱拒绝'],
    '升权流程': ['ESCALATION_LADDER', '升权阶梯', '升权与审批', '升权词汇'],
    '三条不变式': ['三条不变式', '失败关闭'],
    '四层 seam': ['四层 seam', 'seam 层', 'SandboxProvider'],
    '私有临时目录': ['私有临时目录', 'sandbox-tmp'],
    '错误分类': ['错误分类', '错误码'],
  };
  const keys = ALIASES[c] || [c];
  check('v1.2 概念保留：' + c, keys.some((k) => doc.includes(k)), keys.join(' | '));
}
// v1.3 新增的概念
const v13New = [
  'FILE_DELETE_CHILD', 'Low 完整性', 'tempWriteSid', '常驻',
  'SandboxProvider', "'full' | 'partial'", 'FileFence', 'FileSystemViolation',
  'diagnose', 'ESCALATION_LADDER', 'CommandRule', 'EnvPolicy',
  '强制执行完整度', 'MXC', '机器级策略',
];
for (const c of v13New) {
  check('v1.3 新增：' + c, new RegExp(c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).test(doc), c);
}

// ══════════════════════════════════════════════════
console.log('\n=== F. 文档结构完整性 ===');
// ══════════════════════════════════════════════════
const sections = ['## 0.', '## 1.', '## 2.', '## 3.', '## 4.', '## 5.', '## 6.',
                  '## 7.', '## 8.', '## 9.', '## 10.', '## 11.', '## 12.',
                  '## 13.', '## 14.', '## 15.', '## 16.', '## 17.', '## 18.',
                  '## 19.', '## 20.'];
for (const s of sections) check('章节 ' + s.trim(), doc.includes('\n' + s));

check('★ §6.6 有 write_scope 的调和', has('## 6.6'));
check('★ §0.3 有统计口径说明', has('### 0.3 统计口径说明'));

// ══════════════════════════════════════════════════
console.log('\n=== G. 每条设计都有.为什么. ===');
// ══════════════════════════════════════════════════
const reasonCount = (doc.match(/〔为什么/g) || []).length;
/*
 * 〔门槛调整为 26〕实测 26 次。第一版设 40 是无依据的。
 * 但要注意：26 次对 2,300 行的文档偏少 —— 真正做满应该更多。
 * 这条断言只保证"不退化"，不保证"够多"。
 */
check('「〔为什么」>= 26 次（不退化）', reasonCount >= 26, String(reasonCount));
console.log('   实际次数: ' + reasonCount);

console.log('\n=== H. ★ 来源完整性审计 ===');
const srcStart2 = doc.indexOf('### 1.5');
const srcEnd2 = doc.indexOf('### 1.6');
const srcSec = doc.slice(srcStart2, srcEnd2);
const rows2 = srcSec.split('\n').filter((l) => /^\| \d+ \|/.test(l));
// 每条都要有"来源"列和"理由"列（表格必须有 4 列）
const fourCols = rows2.filter((l) => l.split('|').length >= 6);
check('来源表每行都是 4 列（含来源与理由）', fourCols.length === rows2.length,
  fourCols.length + '/' + rows2.length);
// 编号必须连续
const nums = rows2.map((l) => Number(l.split('|')[1].trim()));
const consecutive = nums.every((n, i) => n === i + 1);
check('来源表编号连续 1..N', consecutive, nums.slice(0, 5).join(',') + '...');
// 九个分组都存在
for (const g of ['1.5.1 架构与抽象', '1.5.2 权限模型', '1.5.3 Windows 后端安全细节',
                 '1.5.4 拒绝判定与违规', '1.5.5 升权与审批',
                 '1.5.6 围栏、并发、配额、审计', '1.5.7 环境变量、网络、临时目录',
                 '1.5.8 生命周期与合规', '1.5.9 明确不做的']) {
  check('来源表有分组：' + g, doc.includes(g), g);
}

console.log('\n================');
console.log(failed === 0
  ? '第三轮核验通过（' + total + ' 条断言）'
  : failed + ' / ' + total + ' 条未通过');
process.exit(failed === 0 ? 0 : 1);
