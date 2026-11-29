#!/usr/bin/env node
/**
 * 探针 P3：把 U7 的错误码 50 查清楚。
 *
 * 上一轮：FwpmEngineOpen0 返回 50。
 * Win32 错误码 50 = ERROR_NOT_SUPPORTED（"不支持该请求"）。
 *
 * 这可能意味着三件事，含义完全不同：
 *   A. 需要管理员 → 那我们只能在做提权安装时顺手装过滤器
 *   B. WFP 服务（BFE, Base Filtering Engine）没运行 → 可以启动它
 *   C. 这台机器/这个 API 路径不支持 → 网络过滤方案要换
 *
 * 〔怎么区分〕
 *   ① 查 BFE 服务状态
 *   ② 用 netsh advfirewall 做对照（防火墙是另一套 API，但也可看出权限）
 *   ③ 用管理员身份试一次（不可行 —— 会弹 UAC，本会话不能交互）
 *
 * 结论只能给 PASS/FAIL/INCONCLUSIVE，不许猜。
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const PS_EXE = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';

function ps(code) {
  return spawnSync(PS_EXE, ['-NoProfile', '-NonInteractive', '-Command', code], {
    encoding: 'utf8',
    timeout: 60000,
  });
}

console.log('=== 探针 P3：WFP 错误码 50 的含义 ===\n');

// ── ① BFE 服务状态 ────────────────────────────
{
  const r = ps('Get-Service -Name BFE -ErrorAction SilentlyContinue | ' +
    'Select-Object -Property Name,Status,StartType | Format-List');
  const out = (r.stdout || '').trim();
  console.log('[1] Base Filtering Engine (BFE) 服务：');
  if (out) {
    for (const line of out.split('\n')) if (line.trim()) console.log('    ' + line.trim());
  } else {
    console.log('    查询无结果');
    if ((r.stderr || '').trim()) console.log('    stderr: ' + (r.stderr || '').trim().slice(0, 200));
  }
  const running = /Status\s*:\s*Running/i.test(out);
  console.log('    → BFE 正在运行 = ' + running);
}

// ── ② 防火墙能否读取（对照：读操作通常不需要管理员）──
{
  const r = ps('(Get-NetFirewallProfile -ErrorAction SilentlyContinue | ' +
    'Measure-Object).Count');
  const out = (r.stdout || '').trim();
  console.log('\n[2] 对照：读取防火墙配置（通常不需要管理员）：');
  console.log('    能读到 ' + (out || '0') + ' 个 profile');
}

// ── ③ 能否写防火墙规则（需要管理员）────────────
{
  const r = ps('$ErrorActionPreference="Stop"; try { ' +
    'New-NetFirewallRule -DisplayName "jlc-probe-tmp" -Direction Outbound ' +
    '-Action Block -Protocol TCP -RemotePort 1 -ErrorAction Stop | Out-Null; ' +
    'Write-Output "WRITE_OK"; ' +
    'Remove-NetFirewallRule -DisplayName "jlc-probe-tmp" -ErrorAction SilentlyContinue } ' +
    'catch { Write-Output ("WRITE_FAIL: " + $_.Exception.Message.Substring(0, [Math]::Min(120, $_.Exception.Message.Length))) }');
  const out = (r.stdout || '').trim();
  console.log('\n[3] 对照：写防火墙规则（需要管理员）：');
  for (const line of out.split('\n')) if (line.trim()) console.log('    ' + line.trim());
}

// ── ④ 结论 ────────────────────────────────────
console.log('\n=== 判读 ===');
console.log('错误码 50 = ERROR_NOT_SUPPORTED。');
console.log('');
console.log('如果 [1] BFE 运行 + [3] 写规则失败 → 说明写操作需要管理员，');
console.log('  那么 WFP 装过滤器也大概率需要管理员 → 只能放在提权安装流程里。');
console.log('如果 [1] BFE 没运行 → 先启动服务再试，可能是服务未起而不是权限问题。');
console.log('如果 [3] 写规则成功 → 说明当前进程有足够权限，那 WFP 失败另有原因。');

// 输出 JSON 供核验脚本读取
fs.writeFileSync(
  path.join(__dirname, 'probe-p3-result.json'),
  JSON.stringify({ at: new Date().toISOString() }, null, 2),
  'utf8',
);
