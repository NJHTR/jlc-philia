#!/usr/bin/env node
/**
 * 探针 P2b：定位 SetInformationJobObject 失败原因。
 *
 * 可能原因：
 *   A. infoClass 值错（JobObjectExtendedLimitInformation = 9 ?）
 *   B. struct 布局不对（Marshal.SizeOf 算错）
 *   C. 需要 JobObjectBasicLimitInformation（类 2）而不是 Extended（类 9）
 *   D. 句柄无效
 *
 * 方法：打印 SizeOf、GetLastError、并试两种 infoClass。
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const PS_EXE = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
const CS_PATH = path.join(__dirname, 'probe-jobobject.cs');

function ps(code) {
  return spawnSync(PS_EXE, ['-NoProfile', '-NonInteractive', '-Command', code], {
    encoding: 'utf8',
    timeout: 120000,
  });
}

// 扩展 C#：打印 size + GetLastError
const csExtra = [
  'using System;',
  'using System.Runtime.InteropServices;',
  '',
  'public static class JobApi2 {',
  '    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]',
  '    public static extern IntPtr CreateJobObjectW(IntPtr a, string n);',
  '',
  '    [DllImport("kernel32.dll", SetLastError = true)]',
  '    public static extern bool SetInformationJobObject(IntPtr h, int c, IntPtr p, uint len);',
  '',
  '    [DllImport("kernel32.dll", SetLastError = true)]',
  '    public static extern int GetLastError();',
  '',
  '    [DllImport("kernel32.dll", SetLastError = true)]',
  '    public static extern bool CloseHandle(IntPtr h);',
  '',
  '    // JobObjectBasicLimitInformation（class 2）只需要这一段',
  '    [StructLayout(LayoutKind.Sequential)]',
  '    public struct JOBOBJECT_BASIC_LIMIT_INFORMATION {',
  '        public long PerProcessUserTimeLimit;',
  '        public long PerJobUserTimeLimit;',
  '        public uint LimitFlags;',
  '        public UIntPtr MinimumWorkingSetSize;',
  '        public UIntPtr MaximumWorkingSetSize;',
  '        public uint ActiveProcessLimit;',
  '        public UIntPtr Affinity;',
  '        public uint PriorityClass;',
  '        public uint SchedulingClass;',
  '    }',
  '}',
  '',
].join('\n');
fs.writeFileSync(path.join(__dirname, 'probe-jobobject2.cs'), csExtra, 'utf8');

const script = [
  "$ErrorActionPreference = 'Continue'",
  'Add-Type -Path "' + path.join(__dirname, 'probe-jobobjectcs_none') + '" -ErrorAction SilentlyContinue',
  'Add-Type -Path "' + path.join(__dirname, 'probe-jobobject.cs') + '"',
  'Add-Type -Path "' + path.join(__dirname, 'probe-jobobject2.cs') + '"',
  '',
  '$job = [JobApi]::CreateJobObjectW([IntPtr]::Zero, $null)',
  'Write-Output "job=$job"',
  'if ($job -eq [IntPtr]::Zero) { Write-Output "CREATE_FAIL err=" + [JobApi]::GetLastError(); exit 1 }',
  '',
  '# 试 class 9（Extended）',
  '$info = New-Object JobApi+JOBOBJECT_EXTENDED_LIMIT_INFORMATION',
  '$info.LimitFlags = 0x2000',
  '$size = [System.Runtime.InteropServices.Marshal]::SizeOf($info)',
  'Write-Output "extended size=$size"',
  '$ptr = [System.Runtime.InteropServices.Marshal]::AllocHGlobal($size)',
  '[System.Runtime.InteropServices.Marshal]::StructureToPtr($info, $ptr, $false)',
  '$ok9 = [JobApi]::SetInformationJobObject($job, 9, $ptr, $size)',
  '$err9 = [JobApi]::GetLastError()',
  '[System.Runtime.InteropServices.Marshal]::FreeHGlobal($ptr)',
  'Write-Output "class9 ok=$ok9 err=$err9"',
  '',
  '# 试 class 2（Basic）',
  '$b = New-Object JobApi2+JOBOBJECT_BASIC_LIMIT_INFORMATION',
  '$b.LimitFlags = 0x2000',
  '$size2 = [System.Runtime.InteropServices.Marshal]::SizeOf($b)',
  'Write-Output "basic size=$size2"',
  '$ptr2 = [System.Runtime.InteropServices.Marshal]::AllocHGlobal($size2)',
  '[System.Runtime.InteropServices.Marshal]::StructureToPtr($b, $ptr2, $false)',
  '$ok2 = [JobApi2]::SetInformationJobObject($job, 2, $ptr2, $size2)',
  '$err2 = [JobApi2]::GetLastError()',
  '[System.Runtime.InteropServices.Marshal]::FreeHGlobal($ptr2)',
  'Write-Output "class2 ok=$ok2 err=$err2"',
  '',
  '[JobApi]::CloseHandle($job) | Out-Null',
  '',
].join('\n');

const r = ps(script);
console.log('exit=' + r.status);
for (const line of (r.stdout || '').split('\n')) if (line.trim()) console.log('  ' + line.trim());
const err = (r.stderr || '').trim();
if (err) {
  console.log('stderr:');
  for (const line of err.split('\n').slice(0, 10)) if (line.trim()) console.log('  ' + line.trim());
}
