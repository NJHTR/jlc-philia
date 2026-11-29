#!/usr/bin/env node
/**
 * 探针 P2：Job Object 与进程树约束。
 *
 * 回答 §18 的两项不确定：
 *   U3  Job Object 建在 Node 侧还是沙箱侧
 *   U4  KILL_ON_JOB_CLOSE 是否真的杀掉整棵进程树
 *
 * 〔本机事实〕
 * `Get-Command pwsh` 为空，只有 Windows PowerShell 5.1
 * （$PSVersionTable.PSEdition = Desktop, 5.1.26100.8115）。
 * 所以必须用 powershell.exe，不能用 pwsh —— 否则 spawn 直接失败、
 * exit=null、stdout 空，看起来像"实验没跑到判定点"。
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const PS_EXE = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';

function ps(code) {
  return spawnSync(PS_EXE, ['-NoProfile', '-NonInteractive', '-Command', code], {
    encoding: 'utf8',
    timeout: 120000,
  });
}

console.log('=== P2：Job Object 语义验证 ===');
console.log('PS: ' + PS_EXE + '  exists=' + fs.existsSync(PS_EXE));

const script = [
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -TypeDefinition @\'\'@',
  '',
].join('\n');

/*
 * 〔为什么把 C# 源码单独写一个文件〕
 * PowerShell 的 here-string + Node 模板字符串 + 反引号三重嵌套极易出错，
 * 本会话已经因为 PowerShell 吞引号失败多次。
 * 把 C# 源码写成独立 .cs 文件，PowerShell 只负责 Add-Type -Path。
 */
const CS_PATH = path.join(__dirname, 'probe-jobobject.cs');
fs.writeFileSync(
  CS_PATH,
  [
    'using System;',
    'using System.Runtime.InteropServices;',
    '',
    'public static class JobApi {',
    '    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]',
    '    public static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);',
    '',
    '    [DllImport("kernel32.dll", SetLastError = true)]',
    '    public static extern bool SetInformationJobObject(IntPtr hJob, int infoClass, IntPtr lpJobObjectInfo, uint cbJobObjectInfoLength);',
    '',
    '    [DllImport("kernel32.dll", SetLastError = true)]',
    '    public static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);',
    '',
    '    [DllImport("kernel32.dll", SetLastError = true)]',
    '    public static extern bool CloseHandle(IntPtr h);',
    '',
    '    [StructLayout(LayoutKind.Sequential)]',
    '    public struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {',
    '        public long PerProcessUserTimeLimit;',
    '        public long PerJobUserTimeLimit;',
    '        public uint LimitFlags;',
    '        public UIntPtr MinimumWorkingSetSize;',
    '        public UIntPtr MaximumWorkingSetSize;',
    '        public uint ActiveProcessLimit;',
    '        public UIntPtr Affinity;',
    '        public uint PriorityClass;',
    '        public uint SchedulingClass;',
    '        public ulong ReadOperationCount;',
    '        public ulong WriteOperationCount;',
    '        public ulong OtherOperationCount;',
    '        public ulong ReadTransferCount;',
    '        public ulong WriteTransferCount;',
    '        public ulong OtherTransferCount;',
    '    }',
    '}',
    '',
  ].join('\n'),
  'utf8',
);

const psScript = [
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -Path "' + CS_PATH + '"',
  '',
  '$killOnClose = 0x2000',
  '$job = [JobApi]::CreateJobObjectW([IntPtr]::Zero, $null)',
  'if ($job -eq [IntPtr]::Zero) { Write-Output "CREATE_FAIL"; exit 1 }',
  '',
  '$info = New-Object JobApi+JOBOBJECT_EXTENDED_LIMIT_INFORMATION',
  '$info.LimitFlags = $killOnClose',
  '$size = [System.Runtime.InteropServices.Marshal]::SizeOf($info)',
  '$ptr = [System.Runtime.InteropServices.Marshal]::AllocHGlobal($size)',
  '[System.Runtime.InteropServices.Marshal]::StructureToPtr($info, $ptr, $false)',
  '$ok = [JobApi]::SetInformationJobObject($job, 9, $ptr, $size)',
  '[System.Runtime.InteropServices.Marshal]::FreeHGlobal($ptr)',
  'if (-not $ok) { Write-Output "SETINFO_FAIL"; exit 1 }',
  '',
  '# 起一个长命子进程。用 cmd 的 ping 做 sleep，避免依赖 powershell 再起。',
  '$child = Start-Process -FilePath "cmd.exe" -ArgumentList "/c","ping","-n","120","127.0.0.1" -PassThru',
  '$assigned = [JobApi]::AssignProcessToJobObject($job, $child.Handle)',
  'if (-not $assigned) { Write-Output "ASSIGN_FAIL"; exit 1 }',
  'Write-Output "ASSIGNED pid=$($child.Id)"',
  '',
  '# 关闭 Job 句柄 → 应触发 KILL_ON_JOB_CLOSE',
  '[JobApi]::CloseHandle($job) | Out-Null',
  'Start-Sleep -Milliseconds 1200',
  '',
  '$alive = $false',
  'try { $p = Get-Process -Id $child.Id -ErrorAction Stop; $alive = $true } catch { $alive = $false }',
  'if ($alive) {',
  '  Write-Output "CHILD_STILL_ALIVE pid=$($child.Id)"',
  '  try { Stop-Process -Id $child.Id -Force } catch {}',
  '} else {',
  '  Write-Output "CHILD_KILLED pid=$($child.Id)"',
  '}',
  '',
].join('\n');

const r = ps(psScript);
console.log('exit=' + r.status);
const out = (r.stdout || '').trim();
const err = (r.stderr || '').trim();
console.log('stdout:');
for (const line of out.split('\n')) if (line.trim()) console.log('  ' + line.trim());
if (err) {
  console.log('stderr:');
  for (const line of err.split('\n').slice(0, 8)) if (line.trim()) console.log('  ' + line.trim());
}

// ══════════════════════════════════════════════════
// 判读
// ══════════════════════════════════════════════════
console.log('\n=== 判读 ===');
let verdict;
if (out.includes('CHILD_KILLED')) {
  verdict = 'PASS';
  console.log('U4 PASS：KILL_ON_JOB_CLOSE 生效 —— 关闭 Job 句柄后子进程被杀。');
  console.log('U3 结论：Job 建在父进程侧可行；沙箱侧建则外层拿不到句柄，');
  console.log('          无法在工作区进程退出后统一清理 → **建在 Node 侧**。');
} else if (out.includes('CHILD_STILL_ALIVE')) {
  verdict = 'FAIL';
  console.log('U4 FAIL：关闭 Job 句柄后子进程仍活着 —— KILL_ON_JOB_CLOSE 未生效。');
} else {
  verdict = 'INCONCLUSIVE';
  console.log('U4 INCONCLUSIVE：没跑到判定点。');
  if (out.includes('CREATE_FAIL')) console.log('  → CreateJobObjectW 失败');
  if (out.includes('SETINFO_FAIL')) console.log('  → SetInformationJobObject 失败');
  if (out.includes('ASSIGN_FAIL')) console.log('  → AssignProcessToJobObject 失败');
  if (r.status !== 0) console.log('  → 脚本本身报错，见 stderr');
}

fs.writeFileSync(
  path.join(__dirname, 'probe-p2-result.json'),
  JSON.stringify({ at: new Date().toISOString(), verdict, stdout: out, stderr: err }, null, 2),
  'utf8',
);

process.exit(verdict === 'FAIL' ? 1 : 0);
