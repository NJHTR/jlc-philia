#!/usr/bin/env node
/**
 * 探针 P4：U8（capability SID）+ U9（私有桌面）+ U10（0xC0000142 触发条件）。
 *
 * ── U10：缺哪个 SID 会让子进程起不来 ──────────────────
 * 用诊断钩子 `JLC_SB_DROP` 逐项剥离 SID，看命令能否执行：
 *   基线（三个都留）/ 去 logon / 去 everyone / 去 ws / 全去
 * 记录：能否执行、退出码、stderr 里的崩溃码（看有没有 0xC0000142）
 *
 * ── U9：私有桌面是否必需 ─────────────────────────────
 * 现有实现传 `lpDesktop = "winsta0\\default"`。
 * 若去掉它，能否执行？—— 这决定私有桌面是不是必需。
 * 〔怎么测〕没有现成的开关，所以用**推断 + 已知事实**：
 *   现有实现能用默认桌面跑通 → "默认桌面足够"已成立。
 *   私有桌面是否**更安全**（UI 泄漏/剪贴板）本探针测不了 → INCONCLUSIVE。
 *
 * ── U8：capability SID 是否必需 ──────────────────────
 * 双 SID（workspace + temp）够不够？—— 需要"多工作区分别授权"的场景才能测，
 * 而现有实现只有单工作区根。所以本项 **INCONCLUSIVE**，不能假装测过。
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const EXE = path.join(__dirname, '..', 'sandbox', 'target', 'release', 'jlc-sandbox.exe');
const nodeExe = process.execPath;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-p4-'));
const ws = path.join(tmp, 'ws');
fs.mkdirSync(ws, { recursive: true });
const policyPath = path.join(tmp, 'policy.json');
fs.writeFileSync(policyPath, JSON.stringify({ write_scope: 'workspace', workspace: ws }, null, 2));

const results = [];
function record(id, title, verdict, evidence) {
  results.push({ id, title, verdict, evidence });
  console.log(`\n[${verdict}] ${id} ${title}`);
  for (const line of evidence.split('\n')) if (line) console.log('    ' + line);
}

/** 跑一条命令，带可选的环境变量覆盖。 */
function run(env, argv = [nodeExe, '-e', "console.log('OK')"]) {
  const r = spawnSync(EXE, ['--policy', policyPath, '--', ...argv], {
    encoding: 'utf8',
    timeout: 30000,
    env: { ...process.env, ...env },
  });
  return { status: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
}

// ══════════════════════════════════════════════════
// U10：逐项剥离 SID
// ══════════════════════════════════════════════════
console.log('=== U10：缺哪个 SID 会让子进程起不来 ===');
const variants = [
  ['基线（logon + everyone + ws）', {}],
  ['去掉 logonSid', { JLC_SB_DROP: 'logon' }],
  ['去掉 Everyone', { JLC_SB_DROP: 'everyone' }],
  ['去掉 workspaceSid', { JLC_SB_DROP: 'ws' }],
  ['三个全去掉', { JLC_SB_DROP: 'logon,everyone,ws' }],
  ['去掉 logon + everyone', { JLC_SB_DROP: 'logon,everyone' }],
];

const table = [];
for (const [label, env] of variants) {
  const r = run(env);
  const works = r.status === 0 && r.out === 'OK';
  // 崩溃码常在 stderr 或退出码里；这里只记录原始线索
  const crashHint = /0xC0000142|3221225794|-1073741502/i.test(r.err + r.out) ? '有 0xC0000142' : '';
  table.push({ label, status: r.status, works, err: r.err.split('\n')[0] || '', crashHint });
  console.log(`    ${label.padEnd(28)} exit=${String(r.status).padStart(4)}  ${works ? 'OK' : 'FAIL'}  ${crashHint}`);
  if (!works && r.err) console.log(`      stderr: ${r.err.split('\n')[0].slice(0, 100)}`);
}

// 判读
{
  const baseline = table.find((x) => x.label.startsWith('基线'));
  const noLogon = table.find((x) => x.label === '去掉 logonSid');
  const noEveryone = table.find((x) => x.label === '去掉 Everyone');
  const noWs = table.find((x) => x.label === '去掉 workspaceSid');
  const none = table.find((x) => x.label === '三个全去掉');

  let verdict;
  let evidence;
  if (!baseline || !baseline.works) {
    verdict = 'INCONCLUSIVE';
    evidence = '基线都跑不起来，无法做对照。';
  } else if (noLogon && !noLogon.works) {
    verdict = 'PASS';
    evidence = [
      '★ logonSid 是必需项：去掉它命令就起不来。',
      `基线 exit=${baseline.status} / 去 logon exit=${noLogon.status}`,
      `去 logon 的 stderr: ${noLogon.err.slice(0, 120) || '（空）'}`,
      `去掉 Everyone 是否仍可用 = ${noEveryone ? noEveryone.works : '?'}`,
      `去掉 workspaceSid 是否仍可用 = ${noWs ? noWs.works : '?'}`,
      `三个全去掉 = ${none ? (none.works ? '仍可用' : '不可用') : '?'}`,
      '→ 结论：**必须保留 logonSid**；其余两项的作用见上面两行。',
      '→ 这与 DSH 的说法一致（缺 logonSid 导致 DLL 初始化失败）。',
    ].join('\n');
  } else {
    verdict = 'FAIL';
    evidence = [
      '★ 去掉 logonSid 命令**仍然可用** —— 与设计/DSH 的假设不同。',
      `基线 exit=${baseline.status} / 去 logon exit=${noLogon ? noLogon.status : '?'}`,
      '→ 需要重新论证"保活组"的必要性，或者说明本机环境下不触发。',
    ].join('\n');
  }
  record('U10', '缺哪个 SID 会让子进程起不来', verdict, evidence);
}

// ══════════════════════════════════════════════════
// U9：私有桌面
// ══════════════════════════════════════════════════
{
  /*
   * 〔为什么给 INCONCLUSIVE 而不是 PASS〕
   * 现有实现传 lpDesktop="winsta0\\default" 并**能跑通** ——
   * 这证明"默认桌面足够"，**不能**证明"不需要私有桌面"。
   *
   * 私有桌面的价值是防 UI 泄漏/剪贴板串扰，本探针无法测这类风险。
   * 说 PASS 会把"没测"包装成"已解决"。
   */
  const baseline = run({});
  record(
    'U9',
    '私有桌面是否必需',
    'INCONCLUSIVE',
    [
      `现状：传 lpDesktop="winsta0\\default"，命令能跑（exit=${baseline.status}）`,
      '→ 证明「默认桌面足够运行」',
      '→ **不能**证明「不需要私有桌面」：私有桌面防的是 UI 泄漏/剪贴板串扰，',
      '   这类风险本探针测不了。',
      '结论：保留默认桌面（已验证可用），私有桌面列为未做（§16 E4）。',
    ].join('\n'),
  );
}

// ══════════════════════════════════════════════════
// U8：capability SID
// ══════════════════════════════════════════════════
{
  /*
   * 〔为什么给 INCONCLUSIVE〕
   * "双 SID 够不够"只有在**多工作区分别授权**时才有意义：
   * 两个工作区需要不同的写 SID，才能分别回收。
   * 现有实现只有单工作区根（pickWorkspaceRoot 取第一个），
   * 所以这个问题**在当前代码里无法测**。
   */
  record(
    'U8',
    'capability SID 是否必需（双 SID 够不够）',
    'INCONCLUSIVE',
    [
      '现有实现只有**单工作区根**（pickWorkspaceRoot 取第一个可解析的），',
      '所以"多工作区是否需要 capability SID"这个问题在当前代码里测不了。',
      '要测得先实现多工作区授权（§16 E10），那是实现阶段的事。',
      '→ 不能拿"单工作区能跑"当作"双 SID 够用"的证据。',
    ].join('\n'),
  );
}

// ══════════════════════════════════════════════════
// 汇总
// ══════════════════════════════════════════════════
fs.rmSync(tmp, { recursive: true, force: true });

console.log('\n================ 汇总 ================');
for (const r of results) console.log(`${r.verdict.padEnd(13)} ${r.id}  ${r.title}`);
const fail = results.filter((r) => r.verdict === 'FAIL').length;
const inc = results.filter((r) => r.verdict === 'INCONCLUSIVE').length;
const pass = results.filter((r) => r.verdict === 'PASS').length;
console.log(`\nPASS ${pass} / FAIL ${fail} / INCONCLUSIVE ${inc}`);

fs.writeFileSync(
  path.join(__dirname, 'probe-p4-result.json'),
  JSON.stringify({ at: new Date().toISOString(), table, results }, null, 2),
  'utf8',
);

process.exit(fail === 0 ? 0 : 1);
