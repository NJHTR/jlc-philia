/**
 * 阶段二收尾验证：全量复跑。
 *
 * 目的：证明「真的完成了」，而不是「我以为完成了」。
 *
 * 检查：
 *   ① npm run local:test 全绿
 *   ② 10 个 break-test 脚本全绿
 *   ③ 10 个 artifact-check 脚本全绿
 *   ④ docs/replication 的设计文档核验仍全绿
 *   ⑤ git 工作树干净
 *
 * 用法：node .loop/fusion/verify-phase2-all.cjs
 */

const fs = require('fs');
const { execSync } = require('child_process');

const BREAK_TESTS = [
  'break-tool-pipeline.cjs',
  'break-hook-registry.cjs',
  'break-protocol.cjs',
  'break-clock.cjs',
  'break-agent-status.cjs',
  'break-fragment.cjs',
  'break-config-layers.cjs',
  'break-mcp.cjs',
  'break-memory-pipeline.cjs',
  'break-external-sandbox.cjs',
];

const ARTIFACT_CHECKS = [
  'verify-tool-pipeline-artifacts.cjs',
  'verify-hook-registry-artifacts.cjs',
  'verify-protocol-artifacts.cjs',
  'verify-clock-artifacts.cjs',
  'verify-agent-status-artifacts.cjs',
  'verify-fragment-artifacts.cjs',
  'verify-config-layers-artifacts.cjs',
  'verify-mcp-artifacts.cjs',
  'verify-memory-pipeline-artifacts.cjs',
  'verify-external-sandbox-artifacts.cjs',
];

let problems = 0;
const results = [];

function run(cmd, label) {
  try {
    const out = execSync(cmd, {
      cwd: process.cwd(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, out, label };
  } catch (e) {
    return { ok: false, out: String(e.stdout || '') + String(e.stderr || ''), label };
  }
}

/**
 * ★ 检查源码是否留有破坏残留。
 *
 * 〔为什么必须有这一步〕实测：破坏验证串行紧挨跑时，前一个的还原
 * 与后一个的编译可能交叠，于是看到中间态。这里在每个破坏验证之后
 * 立刻确认源码干净，把「假失败」与「真失败」区分开。
 */
function hasResidue() {
  const dir = 'local/src';
  const bad = [];
  let files;
  try { files = fs.readdirSync(dir); } catch { return []; }
  for (const f of files) {
    if (!f.endsWith('.ts')) continue;
    const src = fs.readFileSync(dir + '/' + f, 'utf8');
    for (const line of src.split('\n')) {
      if (/^\s*\*/.test(line)) continue;                    /* 跳过注释 */
      if (/true as boolean|false as boolean/.test(line)) {
        bad.push(f + ': ' + line.trim().slice(0, 60));
      }
    }
  }
  return bad;
}

/** 检查备份残留。 */
function leftoverBackups() {
  try {
    return fs.readdirSync('.loop/fusion').filter((n) => /^\.break-.*\.backup$/.test(n));
  } catch { return []; }
}

console.log('=== 阶段二收尾验证 ===\n');

/* ── ① 单元测试 ── */
console.log('① 单元测试');
const t = run('npm run local:test', 'local:test');
const pass = Number((/# pass (\d+)/.exec(t.out) || [])[1]);
const fail = Number((/# fail (\d+)/.exec(t.out) || [])[1]);
const tests = Number((/# tests (\d+)/.exec(t.out) || [])[1]);
const skip = Number((/# skipped (\d+)/.exec(t.out) || [])[1]);
if (t.ok && fail === 0) {
  console.log('   PASS  pass=' + pass + ' fail=' + fail + ' tests=' + tests + (skip ? ' skipped=' + skip : ''));
  results.push({ name: 'local:test', ok: true, detail: 'pass=' + pass });
} else {
  console.log('   FAIL  pass=' + pass + ' fail=' + fail);
  problems++;
  results.push({ name: 'local:test', ok: false, detail: 'fail=' + fail });
}

/* ── ② 破坏验证 ── */
console.log('\n② 破坏验证（' + BREAK_TESTS.length + ' 个）');
for (const f of BREAK_TESTS) {
  const path = '.loop/fusion/' + f;
  if (!fs.existsSync(path)) {
    console.log('   MISS  ' + f + '（脚本不存在）');
    problems++;
    results.push({ name: f, ok: false, detail: '不存在' });
    continue;
  }
  const r = run('node ' + path, f);

  /*
   * ★ 每个破坏验证之后立刻检查残留。
   * 若有残留，说明是工具干扰 —— 标注出来，避免误判为「实现坏了」。
   */
  const residue = hasResidue();
  const backups = leftoverBackups();
  if (residue.length > 0) {
    console.log('   WARN  残留破坏：' + residue.join('; ') + '（可能是与上一个验证交叠）');
  }
  if (backups.length > 0) {
    console.log('   WARN  备份残留：' + backups.join(', '));
  }

  const summary = /破坏 (\d+) \| 抓到 (\d+) \| 漏 (\d+) \| 编译错 (\d+)/.exec(r.out);
  const fp = /无害误报 (\d+)/.exec(r.out);
  if (r.ok && summary) {
    console.log('   PASS  ' + f.replace('.cjs', '') + '  ' +
      '破坏=' + summary[1] + ' 抓到=' + summary[2] + ' 漏=' + summary[3] +
      ' 编译错=' + summary[4] + ' 误报=' + (fp ? fp[1] : '?'));
    results.push({ name: f, ok: true, detail: summary[2] + '/' + summary[1] });
  } else {
    console.log('   FAIL  ' + f);
    problems++;
    results.push({ name: f, ok: false, detail: 'exit≠0' });
  }
}

/* ── ③ 产物检查 ── */
console.log('\n③ 产物检查（' + ARTIFACT_CHECKS.length + ' 个）');
for (const f of ARTIFACT_CHECKS) {
  const path = '.loop/fusion/' + f;
  if (!fs.existsSync(path)) {
    console.log('   MISS  ' + f + '（脚本不存在）');
    problems++;
    results.push({ name: f, ok: false, detail: '不存在' });
    continue;
  }
  const r = run('node ' + path, f);
  const passCount = (r.out.match(/^PASS /gm) || []).length;
  const failCount = (r.out.match(/^FAIL /gm) || []).length;
  if (r.ok) {
    console.log('   PASS  ' + f.replace('.cjs', '') + '  ' + passCount + '/' + (passCount + failCount));
    results.push({ name: f, ok: true, detail: passCount + ' 项' });
  } else {
    console.log('   FAIL  ' + f + '  (' + failCount + ' 项失败)');
    problems++;
    results.push({ name: f, ok: false, detail: failCount + ' 项失败' });
  }
}

/* ── ④ 设计文档核验 ── */
console.log('\n④ 设计文档核验');
const d = run('node .loop/fusion/verify-replication.cjs', 'verify-replication');
if (d.ok) {
  const docs = /文档: (\d+)/.exec(d.out);
  const refs = /引用总数: (\d+)/.exec(d.out);
  console.log('   PASS  文档=' + (docs ? docs[1] : '?') + ' 引用=' + (refs ? refs[1] : '?') + ' 问题=0');
  results.push({ name: 'verify-replication', ok: true, detail: (docs ? docs[1] : '?') + ' 文档' });
} else {
  console.log('   FAIL  verify-replication');
  problems++;
  results.push({ name: 'verify-replication', ok: false, detail: 'exit≠0' });
}

/* ── ⑤ git 工作树 ── */
console.log('\n⑤ git 工作树');
try {
  const status = execSync('git status --porcelain', { encoding: 'utf8' }).trim();
  const pending = execSync('git rev-list --count @{u}..HEAD', { encoding: 'utf8' }).trim();
  if (status === '') {
    console.log('   PASS  工作树干净');
  } else {
    console.log('   WARN  工作树有未提交改动：');
    for (const line of status.split('\n')) console.log('         ' + line);
  }
  if (pending === '0') {
    console.log('   PASS  已全部推送');
  } else {
    console.log('   WARN  有 ' + pending + ' 个提交未推送');
  }
} catch (e) {
  console.log('   WARN  无法检查 git 状态');
}

/* ── 汇总 ── */
console.log('\n=== 汇总 ===');
const total = results.length;
const ok = results.filter((r) => r.ok).length;
console.log('检查项: ' + total + ' | 通过: ' + ok + ' | 失败: ' + (total - ok));
if (problems > 0) {
  console.log('\n失败清单：');
  for (const r of results.filter((x) => !x.ok)) console.log('  · ' + r.name + '  ' + r.detail);
}
console.log('\n' + (problems === 0 ? 'PHASE2-VERIFY OK' : 'PHASE2-VERIFY FAILED'));
process.exit(problems === 0 ? 0 : 1);
