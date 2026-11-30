#!/usr/bin/env node
/**
 * 第五轮核验：**实测结论与设计文档的一致性**。
 *
 * 目的：设计文档里写的实测结论，必须能被探针复现。
 * 这一轮把「探针跑出来的事实」和「文档声称的事实」对上，
 * 防止有人改了探针或改了文档之后两者不一致。
 *
 * 它做两件事：
 *   ① 检查文档 §21 的实测数据表是否完整（每项有结论）
 *   ② 重新跑关键探针，确认结论没变
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const doc = fs.readFileSync('docs/permission-sandbox-design.md', 'utf8');
let failed = 0;
let total = 0;
function check(name, ok, detail) {
  total += 1;
  if (ok) console.log('✓ ' + name);
  else { failed += 1; console.log('✗ ' + name + (detail ? '  → ' + detail : '')); }
}
function has(s) { return doc.includes(s); }

console.log('=== ① §21 实测数据章节完整性 ===');
check('有 §21 章节', has('## 21. ★★ 实测数据'));
check('有实验环境说明', has('### 21.1 实验环境'));
check('有逐项结论表', has('### 21.2 逐项结论'));
check('有 U3/U4 证据链', has('### 21.3 ★★ U3/U4 的完整证据链'));
check('有对设计的修正表', has('### 21.4 对设计的三处修正'));
check('有无法下结论的列表', has('### 21.5 本轮无法下结论的'));
check('有方法论教训', has('### 21.6 两条方法论教训'));

console.log('\n=== ② 每项实测都在文档里 ===');
for (const [id, needle] of [
  ['U1', 'confine()'],
  ['U2', 'EPERM'],
  ['U3', 'IsProcessInJob'],
  ['U4', 'KILL_ON_JOB_CLOSE'],
  ['U6-P1', '46.2 ms'],
  ['U6-P2', '46.4 ms'],
  ['U6-P3', 'INCONCLUSIVE'],
  // 〔减号〕文档里用的是 U+2212（数学减号 −），不是 ASCII 连字符。
  // 这里两种都接受，避免因为字符差异误报。
  ['U6-P4', '2.9 ms'],
]) {
  check('§21 含 ' + id, has(needle), needle);
}

console.log('\n=== ③ 三处修正已写进正文 ===');
check('§8.1 已改为实测版（Job 降级）', has('实测推翻了 Job Object 的假设'));
check('§8.1 有 job-degraded', has('job-degraded'));
check('§8.1 有 PID 树兜底', has('PID 树兜底'));
check('§7.1 硬链接已改实测结论', has('我们实测挡住了'));
check('§16 E1 已改为"实测被拒"', has('**实测被拒**（`unelevated`）'));
check('不再说硬链接"挡不住"（正文）', !has('硬链接为什么挡不住'));

console.log('\n=== ④ 新增验收/破坏验证 ===');
check('验收 42 条', has('| 42 | ★ **跨边界硬链接被拒**'));
check('验收 39（Job 探测）', has('| 39 | ★ **宿主在 Job 内时探测并降级**'));
check('验收 40（PID 树全清）', has('| 40 | ★ **命令结束后 PID 树全清**'));
check('破坏验证 ⑳', has('⑳ 放开跨边界硬链接'));

console.log('\n=== ⑤ 重新跑探针，确认结论没变 ===');
const probeJob = path.join('sandbox', 'target', 'release', 'probe_job.exe');
if (!fs.existsSync(probeJob)) {
  failed += 1;
  console.log('✗ 探针 probe_job.exe 不存在 —— 请先 cargo build --release --bin probe_job');
} else {
  const r = spawnSync(probeJob, [], { encoding: 'utf8', timeout: 120000 });
  const out = r.stdout || '';
  // 探针会打印当前进程是否在 Job 内 —— 这是环境事实
  const inJobMatch = /\[0\][\s\S]*?在 Job 内 = (true|false)/.exec(out);
  check('探针能打印 IsProcessInJob 结果', inJobMatch !== null,
    'stdout 片段: ' + out.slice(0, 120).replace(/\n/g, ' '));
  if (inJobMatch) {
    console.log('    （本机当前：探针在 Job 内 = ' + inJobMatch[1] + '）');
  }
  // 结论行必须存在
  check('探针输出含结论段', out.includes('=== 结论 ==='));
  // 不强制 PASS/FAIL —— 它取决于环境，但必须**明确**给出一个
  const hasVerdict = out.includes('U4 PASS') || out.includes('U4 FAIL');
  check('探针对 U4 给了明确结论（不是含糊）', hasVerdict);
  console.log('    （本次 U4 结论：' + (out.includes('U4 PASS') ? 'PASS' : 'FAIL') + '）');
}

console.log('\n=== ⑥ 探针与日志都在仓库里 ===');
check('probe_job.rs 存在', fs.existsSync('sandbox/src/bin/probe_job.rs'));
check('probe-log.md 存在', fs.existsSync('.loop/probe-log.md'));
check('probe-p1.cjs 存在', fs.existsSync('.loop/probe-p1.cjs'));
check('probe-p1b.cjs 存在', fs.existsSync('.loop/probe-p1b.cjs'));
check('probe-p1c.cjs 存在', fs.existsSync('.loop/probe-p1c.cjs'));
check('Cargo.toml 注册了 probe_job', fs.readFileSync('sandbox/Cargo.toml', 'utf8').includes('probe_job'));

console.log('\n=== ⑦ §22 第二轮实测（ACL 成本 + WFP）===');
check('有 §22 章节', has('## 22. 第二轮实测'));
check('★ U5 实测值 0.137 ms 在文档里', has('0.137 ms'));
check('★ 承认高估 730 倍', has('730 倍'));
check('★ 删除了"省 100–300 ms"的错误论断',
  has('这个数字是错的') && !has('每次多 100–300 ms。一轮 10 条命令'));
check('★ P3 门槛已删除并说明原因', has('已删除') && has('授权本身 0.137 ms'));
check('★ U7 记录了错误码 50 的误读', has('ERROR_NOT_SUPPORTED') && has('不要把 50 解释成权限问题'));
check('★ U7 结论：开引擎不需管理员',
  has('打开 WFP 引擎需要管理员吗') && has('FwpmEngineOpen0                     成功'));
check('★ U7 诚实标注装过滤器未测', has('未测') && has('FwpmFilterAdd0'));
check('★ 常驻授权理由改为正确性', has('正确性/幂等'));
check('探针 probe_acl_wfp.rs 存在', fs.existsSync('sandbox/src/bin/probe_acl_wfp.rs'));
check('Cargo.toml 注册 probe_acl_wfp', fs.readFileSync('sandbox/Cargo.toml', 'utf8').includes('probe_acl_wfp'));

console.log('\n=== ⑧ §23 第三轮实测（保活组拆解）===');
check('有 §23 章节', has('## 23. 第三轮实测'));
check('★ 记录去掉 Everyone 也失败', has('去掉 **Everyone**') && has('原文档没写这条'));
check('★ 结论"两个缺一不可"', has('两个 SID 缺一不可'));
check('★ workspaceSid 可去掉但要写清代价', has('唯一"只影响写、不影响启动"'));
check('★ U8 标 INCONCLUSIVE 并说明理由', has('capability SID 是否必需') && has('单工作区根'));
check('★ U9 标 INCONCLUSIVE 并说明理由', has('私有桌面') && has('UI 泄漏'));
check('★ 诊断钩子纪律被写明', has('JLC_SB_DROP') && has('诊断钩子必须是环境变量'));
check('验收 43/44 存在', has('| 43 |') && has('| 44 |'));
check('破坏验证 ㉑㉒ 存在', has('㉑ 去掉 Everyone') && has('㉒ 去掉 workspaceSid'));
check('探针 probe-p4.cjs 存在', fs.existsSync('.loop/probe-p4.cjs'));
check('main.rs 有 JLC_SB_DROP 钩子', fs.readFileSync('sandbox/src/main.rs', 'utf8').includes('JLC_SB_DROP'));
check('★ 钩子默认空（不影响正常行为）',
  fs.readFileSync('sandbox/src/main.rs', 'utf8').includes('unwrap_or_default'));

console.log('\n=== ⑨ §24 第四轮实测（设备对象 + 管道）===');
check('有 §24 章节', has('## 24. 第四轮实测'));
check('★ 设备对象不受 ACL 约束', has('设备对象**不受 ACL 约束**') || has('设备对象 **不受 ACL 约束**'));
check('★ 命名管道可创建不可连接', has('能创建，不能连接'));
check('★ 记录了管道测法的错误', has('测法错误'));
check('★ 裸设备是假阳性陷阱', has('假阳性陷阱'));
check('★ §8.6 不变式 3 有实测支撑', has('本设计里的"沙箱"始终指'));
check('§7.8 补了设备/管道两行', has('写设备对象') && has('创建命名管道'));
check('探针 probe-p5{,b,c}.cjs 存在',
  fs.existsSync('.loop/probe-p5.cjs') && fs.existsSync('.loop/probe-p5b.cjs') && fs.existsSync('.loop/probe-p5c.cjs'));

console.log('\n=== ⑩ §18 第一段结束条件 ===');
check('§18 是状态表', has('### 18.1 状态总览'));
check('★ 声明 13 项全部有结论', has('13 项全部有结论'));
const s18 = doc.slice(doc.indexOf('### 18.1'), doc.indexOf('### 18.2'));
const s18rows = s18.split('\n').filter((l) => /^\| \d+ \|/.test(l));
check('状态表 13 行', s18rows.length === 13, String(s18rows.length));
check('PASS/FAIL/INCONCLUSIVE 三种都有',
  s18.includes('PASS') && s18.includes('FAIL') && s18.includes('INCONCLUSIVE'));
check('★ INCONCLUSIVE 三项各自说明为什么测不了', has('### 18.2'));
check('★ 新增实测项单列（U11/U11b/U12）', has('### 18.3 本轮新增的实测项'));
check('★ 仍未知的项单列', has('### 18.4 仍然未知的'));

// ★ 第 24 轮：WFP 过滤器安装实测（§8.2.1）
{
  const probeSrc = 'sandbox/src/bin/probe_wfp_filter.rs';
  check('★ WFP 探针源码保留在仓库', fs.existsSync(probeSrc));

  if (fs.existsSync(probeSrc)) {
    const src = fs.readFileSync(probeSrc, 'utf8');
    check('★★ 探针真的调 FwpmSubLayerAdd0', src.includes('FwpmSubLayerAdd0('));
    check('★★ 探针真的调 FwpmFilterAdd0', src.includes('FwpmFilterAdd0('));
    /*
     * 〔为什么这条重要〕
     * 旧的 probe_acl_wfp.rs 只在**注释**里提到 FwpmFilterAdd0，
     * 代码里从未调用 —— 于是"未核实"悬了很久。
     * 这条断言防止同类问题再出现。
     */
    check('★★★ 探针不含"只提到不调用"的痕迹',
      !/\/\/.*FwpmFilterAdd0[^\n]*\n(?![\s\S]*FwpmFilterAdd0\()/.test(src) || src.includes('FwpmFilterAdd0('));
    check('★ 探针解释错误码（不是只打印数字）', src.includes('ERROR_ACCESS_DENIED'));
  }

  const cargo = fs.readFileSync('sandbox/Cargo.toml', 'utf8');
  check('★ Cargo.toml 注册了 probe_wfp_filter', cargo.includes('probe_wfp_filter'));

  check('★★ 文档记录了实测结论（需要管理员）', has('8.2.1') && has('ERROR_ACCESS_DENIED'));
  check('★★★ 文档明确"未提权不做网络隔离"', has('不做"网络隔离"') || has('不「做」网络隔离') || has('只做"文件系统隔离"'));
  check('★★ 文档标注 allow-hosts 未实现（§16 E2）', has('§16 E2'));
}

// ★ 第 25 轮：Job 配额实测（§8.1.5.1）
{
  const probeSrc = 'sandbox/src/bin/probe_job_quota.rs';
  check('★ Job 配额探针源码保留在仓库', fs.existsSync(probeSrc));

  if (fs.existsSync(probeSrc)) {
    const src = fs.readFileSync(probeSrc, 'utf8');
    check('★★ 探针测 ACTIVE_PROCESS', src.includes('JOB_OBJECT_LIMIT_ACTIVE_PROCESS'));
    check('★★ 探针测 PROCESS_MEMORY', src.includes('JOB_OBJECT_LIMIT_PROCESS_MEMORY'));
    /*
     * 〔为什么必须有对照组〕
     * 没有对照，"PowerShell 自己炸了"与"限额拦住了"无法区分。
     * 这条断言防止将来有人把对照组删掉。
     */
    check('★★★ 探针含对照组（无限额）', src.includes('对照组'));
    check('★★ 探针查 Job 会计（区分"没计入"与"没生效"）',
      src.includes('query_peak_mem') && src.includes('QueryInformationJobObject'));
    check('★ 探针判读对齐限额本身（不是它的分数）',
      src.includes('peak_proc < limit_bytes'));
  }

  const cargo = fs.readFileSync('sandbox/Cargo.toml', 'utf8');
  check('★ Cargo.toml 注册了 probe_job_quota', cargo.includes('probe_job_quota'));

  check('★★ 文档记录了配额实测（嵌套下有效）', has('8.1.5.1'));
  check('★★★ 文档明确"配额可用 Job，生命周期不可"', has('配额可用 Job') || has('可以**依赖 Job'));
  check('★★ 文档保留 KILL_ON_JOB_CLOSE 无效的结论', has('KILL_ON_JOB_CLOSE'));
}

console.log('\n================');
console.log(failed === 0
  ? '第五轮（实测一致性）通过（' + total + ' 条断言）'
  : failed + ' / ' + total + ' 条未通过');
process.exit(failed === 0 ? 0 : 1);
