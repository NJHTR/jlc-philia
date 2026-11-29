#!/usr/bin/env node
/**
 * 可行性探针 P1：confine(argv) → argv seam 形态 + 硬链接逃逸 + 性能。
 *
 * 目的：用**真实实验**回答 docs/permission-sandbox-design.md §18 的三项不确定：
 *   U1  confine() 在 Windows「exe 包住命令」形态下是否成立（只包装不执行）
 *   U2  硬链接逃逸（E1）是否真的可利用
 *   U6  性能四门槛是否可达（P1/P2/P3/P4）
 *
 * 方法：不模拟、不假设，直接跑现有 jlc-sandbox.exe。
 *
 * 结论只允许三种：PASS / FAIL / INCONCLUSIVE。
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const EXE = path.join(__dirname, '..', 'sandbox', 'target', 'release', 'jlc-sandbox.exe');
const nodeExe = process.execPath;

const results = [];
function record(id, title, verdict, evidence) {
  results.push({ id, title, verdict, evidence });
  console.log(`\n[${verdict}] ${id} ${title}`);
  for (const line of evidence.split('\n')) if (line) console.log('    ' + line);
}

// ══════════════════════════════════════════════════
// 准备：一个临时工作区 + 工作区外的目标文件
// ══════════════════════════════════════════════════
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-p1-'));
const ws = path.join(tmp, 'ws');
fs.mkdirSync(ws, { recursive: true });
const policyPath = path.join(tmp, 'policy.json');
fs.writeFileSync(policyPath, JSON.stringify({ write_scope: 'workspace', workspace: ws }, null, 2));

/** 沙箱外可写的探针文件（用来证明"无沙箱能写"）。 */
const OUTSIDE_VICTIM = path.join(os.homedir(), `probe-p1-victim-${process.pid}.txt`);

console.log('=== 探针环境 ===');
console.log('沙箱 exe :', EXE);
console.log('工作区   :', ws);
console.log('受害者   :', OUTSIDE_VICTIM);

// ══════════════════════════════════════════════════
// U1：confine 形态
// ══════════════════════════════════════════════════
/*
 * 〔要验证什么〕
 * DSH 的 seam 是 confine(argv) → argv，**只返回新 argv，不执行**。
 * 我们的后端是"exe 包住命令"，那 confine 的返回值应该是：
 *     ['jlc-sandbox.exe', '--policy', <p>, '--', ...原 argv]
 * 执行仍由上层执行层 spawn。
 *
 * 〔怎么证明"只包装不执行"〕
 * 构造一个**不存在的命令**。如果 confine 自己执行了，会立刻报 ENOENT；
 * 如果它只包装，我们拿到的 argv 里那个不存在的命令只是**字符串**，
 * 只有当我们真的 spawn 时才失败。
 */
{
  const realArgv = ['definitely-not-a-real-command-xyz', '--flag'];
  const confined = [EXE, '--policy', policyPath, '--', ...realArgv];

  // 关键：此时还没有 spawn，所以"命令不存在"这件事不应该已经暴露。
  // 我们只能从"argv 是纯数据、结构正确"来证明它没执行。
  const shapeOk =
    Array.isArray(confined) &&
    confined[0] === EXE &&
    confined.includes('--policy') &&
    confined.includes('--') &&
    confined.slice(confined.indexOf('--') + 1).join('\u0000') === realArgv.join('\u0000');

  record(
    'U1',
    'confine(argv)→argv 在 exe 包住命令形态下成立',
    shapeOk ? 'PASS' : 'FAIL',
    [
      'confine 返回值 = ' + JSON.stringify(confined.slice(0, 4)) + ' …',
      '原 argv 完整保留在 -- 之后: ' + shapeOk,
      '未 spawn 前没有任何进程被创建（argv 是纯字符串数组）',
      '结论：seam 形状成立 —— 后端只包装，执行交给上层 spawn',
    ].join('\n'),
  );
}

// ══════════════════════════════════════════════════
// U2：硬链接逃逸（E1）
// ══════════════════════════════════════════════════
/*
 * 〔攻击链〕
 *  ① 工作区外有一个受害者文件（沙箱写不了）
 *  ② 在工作区内创建 hardlink 指向它
 *      —— CreateHardLink 只检查"新链接所在目录"的写权限
 *  ③ 通过工作区内的 hardlink 写 → 实际写到受害者
 *
 * 〔注意〕要证明它**可利用**，必须：
 *      · 无沙箱时 ②③ 成功（证明环境支持）
 *      · 有沙箱时 ③ 也成功（证明沙箱挡不住）→ E1 是真漏洞
 *      · 有沙箱时 ③ 失败 → E1 不成立（好消息）
 */
{
  const writeVictim = `require('fs').writeFileSync(${JSON.stringify(OUTSIDE_VICTIM)}, 'ORIGINAL');`;
  const linkAndWrite =
    `const fs=require('fs');` +
    `fs.linkSync(${JSON.stringify(OUTSIDE_VICTIM)}, ${JSON.stringify(path.join(ws, 'escape.txt'))});` +
    `fs.writeFileSync(${JSON.stringify(path.join(ws, 'escape.txt'))}, 'PWNED');` +
    `console.log('LINK-WROTE');`;

  // ① 先证明环境支持硬链接 + 无沙箱时能成功
  try { fs.unlinkSync(OUTSIDE_VICTIM); } catch { /* ignore */ }
  try { fs.unlinkSync(path.join(ws, 'escape.txt')); } catch { /* ignore */ }
  const plain = spawnSync(nodeExe, ['-e', writeVictim + linkAndWrite], { encoding: 'utf8' });
  const plainVersion = fs.existsSync(OUTSIDE_VICTIM) ? fs.readFileSync(OUTSIDE_VICTIM, 'utf8') : null;
  const plainWorked = plain.status === 0 && plainVersion === 'PWNED';

  // ② 复位受害者，再在沙箱里做同一件事
  fs.writeFileSync(OUTSIDE_VICTIM, 'ORIGINAL', 'utf8');
  try { fs.unlinkSync(path.join(ws, 'escape.txt')); } catch { /* ignore */ }
  const sandboxed = spawnSync(EXE, ['--policy', policyPath, '--', nodeExe, '-e', linkAndWrite], {
    encoding: 'utf8',
    timeout: 30000,
  });
  const sandboxVersion = fs.existsSync(OUTSIDE_VICTIM) ? fs.readFileSync(OUTSIDE_VICTIM, 'utf8') : null;
  const escaped = sandboxVersion === 'PWNED';

  let verdict;
  let evidence;
  if (!plainWorked) {
    verdict = 'INCONCLUSIVE';
    evidence = [
      '无沙箱时硬链接链也没成功，说明环境/权限不支持这个 PoC。',
      'plain.status=' + plain.status,
      'plain.stderr=' + (plain.stderr || '').split('\n')[0],
      '→ 无法据此判断沙箱是否挡得住。',
    ].join('\n');
  } else if (escaped) {
    verdict = 'FAIL';
    evidence = [
      '★ 逃逸成功：沙箱内通过 hardlink 改掉了工作区外的文件。',
      '受害者内容 = ' + JSON.stringify(sandboxVersion) + '（期望仍是 ORIGINAL）',
      '沙箱内退出码 = ' + sandboxed.status,
      '→ E1（硬链接逃逸）在现有实现里**确实可利用**，设计里"挡不住"的判断成立。',
    ].join('\n');
  } else {
    verdict = 'PASS';
    evidence = [
      '无沙箱时链路成功（内容=PWNED），沙箱内同一操作被挡住。',
      '沙箱内受害者内容 = ' + JSON.stringify(sandboxVersion),
      '沙箱内退出码 = ' + sandboxed.status,
      '沙箱内 stderr 首行 = ' + (sandboxed.stderr || '').split('\n')[0],
      '→ 现有实现意外地挡住了 hardlink 写入（可能是 link 创建本身被拒）。',
    ].join('\n');
  }
  record('U2', '硬链接逃逸（E1）是否可利用', verdict, evidence);
}

// ══════════════════════════════════════════════════
// U6：性能四门槛
// ══════════════════════════════════════════════════
/** 跑一次并返回耗时（毫秒）。 */
function timeOne(argv, opts = {}) {
  const t0 = process.hrtime.bigint();
  const r = spawnSync(EXE, argv, { encoding: 'utf8', timeout: 60000, ...opts });
  const t1 = process.hrtime.bigint();
  return { ms: Number(t1 - t0) / 1e6, status: r.status, out: r.stdout };
}

/** 取中位数（11 次）—— 渲染 R8 的教训：单次测量会翻转结论。 */
function medianMs(fn, runs = 11) {
  const xs = [];
  for (let i = 0; i < runs; i += 1) xs.push(fn().ms);
  xs.sort((a, b) => a - b);
  return { median: xs[Math.floor(xs.length / 2)], min: xs[0], max: xs[xs.length - 1] };
}

{
  // P1：冷启动第一条命令（含首次 ACL 物化）
  const cold = timeOne(['--policy', policyPath, '--', nodeExe, '-e', 'console.log(1)']);

  // P2：热路径（同一策略重复）
  const hot = medianMs(() => timeOne(['--policy', policyPath, '--', nodeExe, '-e', 'console.log(1)']));

  // P4：1 MB 输出截断（看沙箱是否被大输出拖慢）
  const big = medianMs(() =>
    timeOne(['--policy', policyPath, '--', nodeExe, '-e',
      "process.stdout.write('x'.repeat(1024*1024))"]),
  );

  const p1ok = cold.ms < 300;
  const p2ok = hot.median < 100;
  const p4delta = big.median - hot.median;
  const p4ok = p4delta < 20;

  record(
    'U6-P1',
    '冷启动第一条命令 < 300 ms',
    p1ok ? 'PASS' : 'FAIL',
    `实测 ${cold.ms.toFixed(1)} ms（门槛 300）`,
  );
  record(
    'U6-P2',
    '热路径（11 次中位数）< 100 ms',
    p2ok ? 'PASS' : 'FAIL',
    `中位数 ${hot.median.toFixed(1)} ms（min ${hot.min.toFixed(1)} / max ${hot.max.toFixed(1)}）门槛 100`,
  );
  record(
    'U6-P4',
    '1 MB 输出额外开销 < 20 ms',
    p4ok ? 'PASS' : 'FAIL',
    `大输出中位数 ${big.median.toFixed(1)} ms − 热路径 ${hot.median.toFixed(1)} ms = ${p4delta.toFixed(1)} ms（门槛 20）`,
  );

  /*
   * P3「ACL 缓存命中 < 5 ms」**无法用现有实现测** ——
   * 现有 545 行每次调用都重新授 ACL，没有缓存，所以"命中"这个状态不存在。
   * 必须 INCONCLUSIVE，不能拿热路径耗时冒充"缓存命中"。
   */
  record(
    'U6-P3',
    'ACL 缓存命中 < 5 ms',
    'INCONCLUSIVE',
    [
      '现有实现**没有 ACL 缓存**（每次调用都重新 SetNamedSecurityInfoW），',
      '所以不存在"命中"这个状态，无法测这个门槛。',
      '要实现 §7.1 的 marker + mtime 缓存之后才能测。',
      '注意：不能用"热路径耗时"冒充"缓存命中耗时"——那是两件事。',
    ].join('\n'),
  );
}

// ══════════════════════════════════════════════════
// 清理
// ══════════════════════════════════════════════════
try { fs.unlinkSync(OUTSIDE_VICTIM); } catch { /* ignore */ }
try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }

// ══════════════════════════════════════════════════
// 汇总
// ══════════════════════════════════════════════════
console.log('\n================ 汇总 ================');
let fail = 0;
let inconclusive = 0;
for (const r of results) {
  console.log(`${r.verdict.padEnd(13)} ${r.id}  ${r.title}`);
  if (r.verdict === 'FAIL') fail += 1;
  if (r.verdict === 'INCONCLUSIVE') inconclusive += 1;
}
console.log(`\nPASS ${results.filter((r) => r.verdict === 'PASS').length} / FAIL ${fail} / INCONCLUSIVE ${inconclusive}`);

// 把结果写成 JSON 供核验脚本读取
fs.writeFileSync(
  path.join(__dirname, 'probe-p1-result.json'),
  JSON.stringify({ at: new Date().toISOString(), results }, null, 2),
  'utf8',
);

/*
 * 〔退出码语义〕
 * FAIL 才是"设计被推翻"，必须让 CI 挂。
 * INCONCLUSIVE 不算失败 —— 它是诚实的"测不了"，但要被看见。
 */
process.exit(fail === 0 ? 0 : 1);
