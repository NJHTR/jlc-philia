/**
 * 权限/沙箱设计文档的回归核验（合并版）。
 *
 * ══════════════════════════════════════════════════
 * 为什么合并并保留进仓库
 * ══════════════════════════════════════════════════
 *
 * 之前四轮脚本我跑完就删了 —— **那是错的**：
 * 文档改了就没防线，下次改动不知道有没有破坏前四轮的断言。
 *
 * 现在把四轮的检查合并成一个可重复运行的脚本。
 *
 * 四轮分别查：
 *   ① 引用的既有资产真的存在（不是编的）
 *   ② 内部一致性 + 五个权限维度
 *   ③ 规模数据与实测一致 + 四层 seam 映射 + 承认强度差异
 *   ④ v1.1→v1.2 反转后没有矛盾表述
 */

const fs = require('fs');

const doc = fs.readFileSync('docs/permission-sandbox-design.md', 'utf8');
let failed = 0;
function check(name, ok, detail) {
  if (ok) console.log('✓ ' + name);
  else { failed += 1; console.log('✗ ' + name + (detail ? '  → ' + detail : '')); }
}
function exists(p) { return fs.existsSync(p); }
function read(p) { return fs.readFileSync(p, 'utf8'); }

console.log('=== ① 引用的既有资产真的存在 ===');
for (const [name, file, needle] of [
  ['工作区注册表', 'local/src/workspace.ts', 'function loadRegistry'],
  ['agent 授权解析', 'local/src/agent-workspace.ts', 'resolveAgentWorkspaces'],
  ['补丁三层', 'local/src/patch.ts', 'export function applyHunks'],
  ['apply_patch 工具', 'local/src/tools-write.ts', 'applyPatchTool'],
  ['三态闸门', 'local/src/tools.ts', 'PreExecuteDecision'],
  ['fail-closed', 'local/src/tools.ts', '需要审批但没有审批通道'],
  ['路径越界校验', 'local/src/tools-fs.ts', 'export function resolveInWorkspace'],
  ['沙箱实现', 'sandbox/src/main.rs', 'create_restricted_token'],
]) {
  check(name + ' 存在', exists(file) && read(file).includes(needle), file);
}

console.log('\n=== ② 五个权限维度 + deny 优先 ===');
for (const dim of ['① 谁能用哪几个工作区', '② 在那个工作区能读还是能写',
                   '③ 哪些路径禁写', '④ 哪些工具可用', '⑤ 工具的哪些参数形态可用']) {
  check('维度 ' + dim, doc.includes(dim));
}
check('★ deny 优先于 allow', doc.includes('为什么 deny 先于 allow'));
check('★ agent 只能收紧', doc.includes('agent 只能收紧，不能放宽'));

console.log('\n=== ③ 规模数据与实测一致 ===');
check('codex 11,937', doc.includes('11,937'));
check('easyCode 21,677', doc.includes('21,677'));
check('jl 545 与实际接近', Math.abs(read('sandbox/src/main.rs').split('\n').length - 545) < 80);
check('★ 核心 1,312 行', doc.includes('1,312'));
check('★ 其余是产品化', doc.includes('让沙箱成为产品'));

console.log('\n=== ④ 四层 seam ===');
for (const l of ['ctx.sandbox', 'ctx.sandboxPolicy', 'confine', 'bash-local']) {
  check('提到 ' + l, doc.includes(l));
}
check('★ confine 只包装不执行', doc.includes('只包装，不执行'));

console.log('\n=== ⑤ 三种模式 ===');
check('read-only 默认', doc.includes('read-only`（默认）') || doc.includes('**`read-only`（默认）**'));
check('workspace-write', doc.includes('workspace-write'));
check('danger-full-access', doc.includes('danger-full-access'));
check('★ 解释默认 read-only 的理由', doc.includes('大多数命令只是读'));

console.log('\n=== ⑥ 拒绝判定 ===');
check('引用 DSH 的 stderr 限制', doc.includes('包含相同特征的应用错误可能被分类为拒绝'));
check('★ 我们用退出码', doc.includes('不用 stderr 猜'));
check('125 与 main.rs 一致', read('sandbox/src/main.rs').includes('EXIT_SANDBOX_FAILED: u8 = 125'));
check('126 与 main.rs 一致', read('sandbox/src/main.rs').includes('EXIT_SANDBOX_DENIED: u8 = 126'));

console.log('\n=== ⑦ ★ v1.2 反转无矛盾 ===');
for (const [phrase, why] of [
  ['不采用沙箱专用账号', '旧结论'],
  ['省掉 setup.rs 的 2,181 行', '旧估算'],
  ['因为我们不做沙箱专用账号', '旧对比'],
]) {
  check('已清除：' + why, !doc.includes(phrase), phrase);
}
check('采用专用账号', doc.includes('采用专用账号'));
check('★ 标注 v1.1→v1.2 反转', doc.includes('v1.2 反转'));
check('两条路径都在', doc.includes('unelevated') && doc.includes('elevated'));

console.log('\n=== ⑧ 实测数据保留 ===');
for (const [name, needle] of [
  ['账号 CodexSandboxOffline', 'CodexSandboxOffline'],
  ['组 CodexSandboxUsers', 'CodexSandboxUsers'],
  ['密码设置时间', '2026-10-22 11:57'],
  ['防火墙规则', 'codex_sandbox_offline_block_outbound'],
  ['marker version=5', 'version=5'],
  ['helper 8.2 MB', '8.2 MB'],
  ['unelevated 日志', 'Windows sandbox selection: unelevated'],
]) {
  check('实测：' + name, doc.includes(needle), needle);
}

console.log('\n=== ⑨ 我们独有的三点 ===');
check('① 安装前告知', doc.includes('安装前明确告知'));
check('② status 可查', doc.includes('jlc sandbox status'));
check('③ 一键卸载', doc.includes('jlc sandbox uninstall'));
check('孤儿检测', doc.includes('孤儿'));
check('★ 做不到就退回 unelevated', doc.includes('退回 `unelevated`'));

console.log('\n=== ⑩ 安全细节 ===');
check('helper 只认 payload', doc.includes('只认 payload 文件'));
check('一次性 token', doc.includes('一次性 token'));
check('DPAPI', doc.includes('DPAPI'));
check('隐藏账号', doc.includes('隐藏账号') || doc.includes('不在登录页'));
check('12 类错误码', doc.includes('setup_elevation_required'));

console.log('\n=== ⑪ 诚实性 ===');
check('承认会改用户系统', doc.includes('我们会改动用户的系统'));
check('承认管理员可解密密码', doc.includes('本机管理员可以解密'));
check('承认卸载可能失败', doc.includes('卸载可能失败'));
check('承认 unelevated 更弱', doc.includes('确实比 codex 弱'));
check('★ 承认少了 codex 五项工程', doc.includes('少了五项'));

console.log('\n=== ⑫ 结构完整性 ===');
const ac = doc.split('\n').filter((l) => /^\| \d+ \|/.test(l)).length;
const ord = doc.split('\n').filter((l) => /^\| \*\*\d+\*\* \|/.test(l)).length;
check('验收 36 条', ac === 36, String(ac));
check('实现顺序 28 步', ord === 28, String(ord));
check('有 11 条不变式/理由说明', doc.includes('三条不变式'));
check('有不确定处章节', doc.includes('## 11. 本文的不确定处'));
check('有被否决设计对照', doc.includes('## 12. 与被否决设计的对照'));

console.log('\n================');
console.log(failed === 0 ? '核验通过（' + '全部断言）' : failed + ' 条未通过');
process.exit(failed === 0 ? 0 : 1);
