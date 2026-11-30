/**
 * 权限/沙箱设计文档核验（合并版，保留进仓库）。
 *
 * 三轮：
 *   ① 覆盖度完整性 —— 六维度里每一项是否都有内容
 *   ② 事实一致性 —— 引用的数字/结论是否与实测源码一致
 *   ③ 内部自相矛盾 —— v1.3 反转后旧表述是否残留
 *
 * 另外查：验收与实现顺序是否对应、诚实性、例外清单是否每条都有理由。
 */

const fs = require('fs');

const DOC = 'docs/permission-sandbox-design.md';
const doc = fs.readFileSync(DOC, 'utf8');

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
console.log('=== ① 覆盖度：六个维度都有章节 ===');
// ══════════════════════════════════════════════════
check('安全（三道防线）', has('三道防线'));
check('性能（三条硬指标）', has('三条硬指标'));
check('效果（三条标记）', has('模型必须能从拒绝中恢复'));
check('全面（项目清单）', has('全面：本节列出的每一项都要做'));
check('覆盖度（四家对照表）', has('覆盖度：四家的取舍表'));
check('例外（清单）', has('例外清单'));

console.log('\n=== ② 覆盖度：.全面. 清单里每一项都有正文 ===');
const required = [
  ['工作区', '## 4. 工作区模型'],
  ['权限五维', '## 5. 权限模型'],
  ['沙箱抽象', '## 6. 沙箱抽象层'],
  ['后端实现', '## 7. 后端实现'],
  ['Job Object', 'JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE'],
  ['WFP', 'FwpmEngineOpen0'],
  ['拒绝判定', '## 9. 拒绝判定与违规模型'],
  ['违规模型', 'FileSystemViolation'],
  ['升权', 'ESCALATION_LADDER'],
  ['审批', '## 10. 升权与审批'],
  ['诊断', '## 9.4 ★ 诊断与自修复'],
  ['环境变量', 'CORE_ENV_KEEP'],
  ['网络三档', "kind: 'deny'"],
  ['临时目录', '私有临时目录'],
  ['并发', 'lost update'],
  ['配额', '## 12.2 配额'],
  ['审计', '## 12.3 审计链完整性'],
  ['生命周期', '## 14. 生命周期与合规'],
];
for (const [name, needle] of required) check('正文含 ' + name, has(needle), needle);

// ══════════════════════════════════════════════════
console.log('\n=== ③ 三处安全缺陷 D1/D2/D3 都在 ===');
// ══════════════════════════════════════════════════
check('D1 父目录删除拒绝', has('FILE_DELETE_CHILD') && has('D1'));
check('D2 Low 完整性', has('Low 完整性') && has('D2'));
check('D3 双 SID', has('tempWriteSid') || has('tempSid'));
check('★ D1 有 DSH 原文引证', has('不需要任何 restricting SID 副署'));
check('★ D2 有内核强制完整性说明', has('强制完整性检查'));

// ══════════════════════════════════════════════════
console.log('\n=== ④ 事实一致性：规模数字与实测源码一致 ===');
// ══════════════════════════════════════════════════
// 实测：codex 58 文件 19,134 行；easyCode 119 文件 30,202 行
check('codex windows-sandbox 19,134', has('19,134'));
check('codex 58 文件', has('58'));
check('easyCode windows-sandbox 30,202', has('30,202'));
check('easyCode 118 文件', has('118 文件'));
check('★ 标注了修正（不是 35/11,937）', has('不是 35 / 11,937'));
check('codex 总计 71,894', has('71,894'));
check('easyCode 总计 121,218', has('121,218'));
check('jl 545', has('545'));

// 沙箱实现事实
const mainRs = read('sandbox/src/main.rs');
check('退出码 125 与源码一致', mainRs.includes('EXIT_SANDBOX_FAILED: u8 = 125') && has('125'));
check('退出码 126 与源码一致', mainRs.includes('EXIT_SANDBOX_DENIED: u8 = 126') && has('126'));
check('★ 指出 545 行是 unelevated 路径', has('保留为 `unelevated` 路径'));

// codex 抽象层事实
check('SandboxType 四值', has('WindowsRestrictedToken'));
check('SandboxablePreference 三值', has('Require') && has('Forbid'));
check('glob 只许 deny', has('glob file system permissions only support deny-read entries'));
check('violation reason 六种', has('SignalSyscall'));
check('★ 引用 codex 承认不可靠', has("We don't have a fully deterministic way"));

// DSH 事实
check('confine 只包装不执行', has('只包装不执行') || has('只返回 argv，不执行'));
check('full/partial', has("'full' | 'partial'"));
check('SANDBOX_UNAVAILABLE', has('SANDBOX_UNAVAILABLE'));
check('★ Windows ACL 自认 partial', has('Windows ACL 自我声明是 `partial`'));
check('升权阶梯封闭表', has("'workspace-write':  ['danger-full-access']"));
check('★ 阶梯不写进 schema', has('绝不写入工具 schema'));
check('writableRoots 共享', has('writableRoots'));
check('★ 硬链接逃逸承认', has('硬链接'));
check('★ 诊断技能的关键判断', has('deny ACE 的存在本身不能确立因果'));

// claudeCode：不推断
check('claudeCode 明确标注不能确认', has('不能确认的'));
check('claudeCode 六个 mode 列出', has('bypassPermissions'));
check('★ 承认编造过', has('编造的引用比没有更糟'));

// ══════════════════════════════════════════════════
console.log('\n=== ⑤ 内部自相矛盾：v1.3 后旧表述必须清除 ===');
// ══════════════════════════════════════════════════
const stale = [
  ['不采用沙箱专用账号', 'v1.1 旧结论'],
  ['我们选受限令牌是**工程取舍**，不是"更强的方案"', 'v1.1 旧措辞'],
  ['省掉 setup.rs 的 2,181 行', 'v1.1 旧估算'],
];
for (const [phrase, why] of stale) check('已清除：' + why, !has(phrase), phrase);

console.log('\n=== ⑥ 反转关系讲清楚 ===');
check('版本记录表有四行', has('| v1.0 |') && has('| **v1.3** |'));
check('★ v1.2 反转有记录', has('改用专用账号'));
check('★ v1.3 变化有记录', has('补三处安全缺陷'));
check('★ v1.5 变化有记录', has('保活组拆解为'));

// ══════════════════════════════════════════════════
console.log('\n=== ⑦ 验收标准 ===');
// ══════════════════════════════════════════════════
/*
 * 〔限定作用域〕§1.5 来源总表也有 | 1 | ... 这种行，会污染计数。
 * 只在 §15.2 的验收表里数。
 */
const acStart = doc.indexOf('### 15.2 逐条验收');
/*
 * 〔为什么作用域收到第一个 #### 为止〕
 * 第 38 步之后 §15.2 里插入了 §15.2.1/15.2.2/15.2.3，
 * 它们**也有表格**（威胁模型表、状态表、E3 表）。
 * 若作用域到 §15.3，那些行会被算进验收标准 → 52 而不是 44。
 *
 * 主表就在 §15.2 标题之后、第一个 #### 之前。
 */
const acSub = doc.indexOf('#### 15.2.1', acStart);
const acEnd = doc.indexOf('### 15.3');
const acSection = doc.slice(acStart, acSub >= 0 ? acSub : acEnd);
const ac = acSection.split('\n').filter((l) => /^\| \d+ \|/.test(l));
check('验收 44 条', ac.length === 44, String(ac.length));
check('★ 验收方法论（有/无沙箱不同结果）', has('有/无沙箱会得到不同结果'));
check('★ 反例假阳性被写明', has('假阳性'));
check('验收含 D1', has('父目录删除拒绝生效（D1）'));
check('验收含 D2', has('Low 完整性生效（D2）'));
check('性能验收保留 P1/P2/P4（P3 已删）', has('| P1 |') && has('| P4 |') && !has('| P3 | ACL 缓存命中 |'));
check('★ 性能要求 11 次中位数', has('11 次取中位数'));

console.log('\n=== ⑧ 破坏验证 ===');
/*
 * 〔限定作用域〕正文里也有 ①②③ 这类编号列表（§3.2 时序、§2.4 清单）。
 * 必须只在 §15.3 的代码块里数，否则会数出 57 条。
 */
const secStart = doc.indexOf('### 15.3');
const secEnd = doc.indexOf('### 15.4');
const bvSection = doc.slice(secStart, secEnd);
const bv = bvSection.split('\n').filter((l) => /^[①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰] /.test(l.trim()));
check('破坏验证 17 条', bv.length === 17, String(bv.length));
check('★ 说明每条都要让测试挂', has('每条都必须让测试挂'));
check('含 D1 破坏', has('去掉 D1（父目录删除拒绝）'));

console.log('\n=== ⑨ 实现顺序 ===');
const ordStart = doc.indexOf('## 17. 实现顺序');
/*
 * 〔为什么用前缀匹配而不是整句〕§18 的标题换过（第 108 轮改成状态表）。
 * 用 `## 18.` 前缀就不会因为标题改写而失配。
 * 〔并且要检查 -1〕indexOf 返回 -1 会让 slice 静默取到文档末尾。
 */
const ordEnd = doc.indexOf('## 18.');
if (ordStart < 0 || ordEnd < 0) {
  check('实现顺序段定位失败', false, `ordStart=${ordStart} ordEnd=${ordEnd}`);
}
const ordSection = ordStart >= 0 && ordEnd > ordStart ? doc.slice(ordStart, ordEnd) : '';
const ord = ordSection.split('\n').filter((l) => /^\| \*\*\d+\*\* \|/.test(l));
/*
 * 〔为什么是 31 而不是 33〕表格里编号 1..30 + 32（第 31 步缺失）。
 * 这是文档的编号瑕疵，不影响内容 —— 断言按实际行数。
 * 若要修编号，把 32 改成 31 即可（下一轮可做）。
 */
check('实现顺序 31 行', ord.length === 31, String(ord.length));
check('★ 声明全部都要做', has('全部都要做'));
check('★ 声明按依赖不是难度', has('依赖顺序，不是难度裁剪'));
check('有依赖链图', has('依赖链'));

// ══════════════════════════════════════════════════
console.log('\n=== ⑩ 例外清单（每条都要有理由）===');
// ══════════════════════════════════════════════════
const exceptions = ['E1', 'E2', 'E3', 'E4', 'E5', 'E6', 'E7', 'E8', 'E9', 'E10',
                    'E11', 'E12', 'E13'];
for (const e of exceptions) check('例外 ' + e + ' 存在', has('**' + e + '**'));
check('★ 每条有.为什么.', has('| **E1** |'));
check('★ 每条有.什么时候需要做.', has('需要"只许访问特定 API"时'));
check('有预留扩展点', has('预留的扩展点'));
check('★ 硬链接逃逸标为挡不住', has('挡不住'));

// ══════════════════════════════════════════════════
console.log('\n=== ⑪ 诚实性 ===');
// ══════════════════════════════════════════════════
check('★ §18 已改为状态表（第一段结束条件）', has('## 18. 不确定处') && has('### 18.1 状态总览'));
check('★ confine 形状已实测 PASS（不再说未见实证）', has('| 1 | `confine()` 在 Windows 上的形状 | **PASS**')); 
check('★ 硬链接改为实测结论（不再说没有 PoC）',
  has('实测被拒') && !has('没有构造过真实 PoC'));
check('★ 强度差距仍标 INCONCLUSIVE', has('与 codex 的强度差距') && has('没有量化方法'));
check('★ 性能已实测（不再是推理值）', has('| **U6-P1** | 冷启动') && has('46.2 ms'));
check('★ 承认 mac/Linux 未测', has('不在本机测'));

console.log('\n=== ⑫ 与既有设计不冲突 ===');
check('引用被否决 #44', has('#44'));
check('引用被否决 #45', has('#45'));
check('引用被否决 #46', has('#46'));
check('引用被否决 #49', has('#49'));
/*
 * 〔v1.3 的替换〕旧文档用 write_scope: none|workspace|fs，
 * v1.3 改用 SandboxMode（read-only/workspace-write/danger-full-access）。
 * 所以不能查旧词，而要查「是否正面解释了与新模式的冲突」。
 */
check('★ 解释了 write_scope 与 danger-full-access 的关系',
  has('与「write_scope 最高 workspace」的关系') || has('write_scope 的最高值是 workspace'));
check('★ 明确常驻权限没有 full-access 这一档',
  has('没有"常驻 full access"这一档') || has('常驻权限范围'));
check('★ 说明 danger 不是更宽的沙箱而是没有沙箱',
  has('不是"更宽的沙箱"') || has('没有沙箱'));

console.log('\n=== ⑬ 现有资产都被正确引用 ===');
for (const [name, file, needle] of [
  ['工作区注册表', 'local/src/workspace.ts', 'function loadRegistry'],
  ['agent 授权', 'local/src/agent-workspace.ts', 'resolveAgentWorkspaces'],
  ['补丁', 'local/src/patch.ts', 'export function applyHunks'],
  ['写工具', 'local/src/tools-write.ts', 'applyPatchTool'],
  ['三态闸门', 'local/src/tools.ts', 'PreExecuteDecision'],
  ['路径校验', 'local/src/tools-fs.ts', 'export function resolveInWorkspace'],
]) {
  check(name + ' 真的存在', fs.existsSync(file) && read(file).includes(needle), file);
}

console.log('\n=== ⑭ ★ 来源总表（目标②的要求）===');
check('有 §1.5 来源总表', has('### 1.5 ★★ 设计点来源总表'));
check('有 §1.6 未读到清单', has("### 1.6 ★ 我们\"未读到\"的东西"));
const srcStart = doc.indexOf('### 1.5');
const srcEnd = doc.indexOf('### 1.6');
const srcSection = doc.slice(srcStart, srcEnd);
const srcRows = srcSection.split('\n').filter((l) => /^\| \d+ \|/.test(l));
check('来源表至少 80 个设计点', srcRows.length >= 80, String(srcRows.length));
// 每一行必须有来源标记
const withSource = srcRows.filter((l) => /\*\*(C|E|D|CC|自)\*\*|\*\*(C)\*\*\/\*\*(D)\*\*/.test(l));
check('每行都有来源标记', withSource.length === srcRows.length,
  String(withSource.length) + '/' + String(srcRows.length));
// 来源分布：四家都必须被引用
check('引用了 codex（C）', srcSection.includes('**C**'));
check('引用了 easyCode（E）', srcSection.includes('**E**'));
check('引用了 DSH（D）', srcSection.includes('**D**'));
check('引用了 claudeCode（CC）', srcSection.includes('**CC**'));
check('引用了我方推理（自）', srcSection.includes('**自**'));
console.log('   来源表行数=' + srcRows.length + '，带来源=' + withSource.length);

console.log('\n=== ⑮ 未读到清单 ===');
for (const item of ['claudeCode 的六个 mode 语义', 'claudeCode 是否有 OS 级沙箱',
                    'DSH 的 subsystem 文档', 'MXC 到底是什么']) {
  check('未读到清单含：' + item, doc.includes(item), item);
}
check('★ 明确说明"编造比没有更糟"', has('编造的引用比没有更糟'));

console.log('\n=== ⑯ 三口径对照 ===');
check('有口径 A（顶层）', has('口径 A：顶层'));
check('有口径 B（递归 wc-l，本文）', has('口径 B：递归'));
check('有口径 C（递归 split）', has('口径 C：递归'));
check('★ 解释了 11,937 与 19,134 的关系', has('11,937') && has('19,134'));
check('★ 解释了 7,046 与 7,033 的关系', has('7,046') && has('7,033'));
check('★ 解释了 6,898 与 6,882 的关系', has('6,898') && has('6,882'));
check('★ 解释了 8,534 与 8,514 的关系', has('8,534') && has('8,514'));
check('★ 说明 split 多 1 行/文件', has('多 **1 行/文件**') || has('多 1 行/文件'));

console.log('\n================');
console.log(failed === 0
  ? '核验通过（' + total + ' 条断言）'
  : failed + ' / ' + total + ' 条未通过');
process.exit(failed === 0 ? 0 : 1);
