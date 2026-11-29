#!/usr/bin/env node
/**
 * 探针 P2c：确认"当前进程在外部 Job 内"是否是唯一根因。
 *
 * 〔上一轮现象〕
 *   [0] 当前进程在 Job 内 = true
 *   [1] Assign 到我的 Job 成功，IsProcessInJob = true
 *   [2] TerminateJobObject 返回成功，但进程仍活着
 *   [3] KILL_ON_JOB_CLOSE 关句柄后进程仍活着
 *
 * 〔假设〕本进程（探针）已经被某个外层 Job 包住。
 * Windows 的嵌套 Job 规则：内层 Job 的「终止成员」「KILL_ON_JOB_CLOSE」
 * 不影响外层 Job 的成员 —— 外层才是生命周期的所有者。
 *
 * 〔怎么验证〕
 * 用一个**不被外层 Job 包住**的方式启动探针：
 *   · 通过 `start` / `schtasks` / 让 explorer 启动   —— 复杂
 *   · 更简单：先创建 Job，**把探针自己放进一个新 Job**，再看是否仍失败
 *     （如果所有 Job 都被外层包住，DETACH 才是正解）
 *   · 最直接：用 `timeout` 之类没有 Job 的管道？
 *
 * 实际上最可靠的办法：**测"内层 Job 是否能杀掉自己新建的进程"**。
 * 如果外层 Job 存在，内层 Job 的 Terminate 不生效 —— 这正是 [2] 的现象。
 */

const { spawnSync } = require('child_process');
const path = require('path');

const PROBE = path.join(__dirname, '..', 'sandbox', 'target', 'release', 'probe_job.exe');

console.log('=== 探针 P2c：环境诊断 ===\n');

/*
 * ① 直接跑（当前上下文里跑，可能已被外层 Job 包住）
 */
const direct = spawnSync(PROBE, [], { encoding: 'utf8', timeout: 120000 });
console.log('[A] 直接 spawn 探针：');
console.log('    exit=' + direct.status);
const aInJob = (direct.stdout || '').includes('在 Job 内 = true');
console.log('    探针自身在 Job 内 = ' + aInJob);

/*
 * ② 通过 cmd /c start 启动 —— start 会创建**新进程**，
 *    但通常仍继承外层 Job（Job 是继承的）。
 */
const viaStart = spawnSync('cmd', ['/c', 'start', '/wait', '/b', PROBE], {
  encoding: 'utf8',
  timeout: 120000,
});
console.log('\n[B] 经 cmd start 启动：');
console.log('    exit=' + viaStart.status);
const bInJob = (viaStart.stdout || '').includes('在 Job 内 = true');
console.log('    探针自身在 Job 内 = ' + (bInJob ? 'true' : 'false（或输出被 start 吞掉）'));

/*
 * ③ 关键实验：如果外层 Job 是根因，那么"内层 Job 杀不掉成员"应该
 *    只在**被外层包住**时发生。用一个完全独立的进程树（schtasks）验证，
 *    但那要建计划任务 —— 侵入性太强。
 *
 * 改用低成本判断：查本会话的父进程链，看是否有 Job 宿主（如 Windows Terminal）。
 */
const parentChain = spawnSync(
  'powershell',
  ['-NoProfile', '-NonInteractive', '-Command',
    '$p = Get-CimInstance Win32_Process -Filter "ProcessId=$PID"; ' +
    'for ($i=0; $i -lt 5 -and $p; $i++) { Write-Output ("{0} {1}" -f $p.ProcessId, $p.Name); ' +
    '$pp = $p.ParentProcessId; $p = Get-CimInstance Win32_Process -Filter "ProcessId=$pp" }'],
  { encoding: 'utf8', timeout: 60000 },
);
console.log('\n[C] 父进程链（判断是谁放了 Job）：');
for (const line of (parentChain.stdout || '').split('\n')) {
  if (line.trim()) console.log('    ' + line.trim());
}

console.log('\n=== 判读 ===');
if (aInJob) {
  console.log('结论：探针进程**确实在外部 Job 内**。');
  console.log('  → 这解释了 [2] TerminateJobObject 无效、[3] KILL_ON_JOB_CLOSE 无效。');
  console.log('  → Windows 嵌套 Job 规则：内层 Job 不拥有生命周期，外层才是所有者。');
  console.log('  → 设计必须改：**不能依赖 Job Object 做"后台进程清理"的硬保证**，');
  console.log('    除非我们的宿主本身不在 Job 内（多数终端/IDE/服务都在）。');
} else {
  console.log('结论：探针不在 Job 内，那 [2][3] 失败另有原因，需要继续查。');
}
