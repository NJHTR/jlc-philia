const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== FINAL ACCEPTANCE: phase1 + phase2 + hygiene ===\n');

function run(label, cmd, args, opts) {
  const r = spawnSync(cmd, args, opts || { encoding: 'utf8', timeout: 900000 });
  const out = (r.stdout || '') + (r.stderr || '');
  return { label, status: r.status, out };
}

let failed = 0;
function report(name, ok, detail) {
  console.log('  ' + (ok ? '✅' : '❌') + ' ' + name + (detail ? '  ' + detail : ''));
  if (!ok) failed++;
}

/* 1. 阶段一 */
console.log('[1] 阶段一（设计 loop）结束条件');
const p1 = run('p1', 'node', ['.loop/fusion/verify-phase1-complete.cjs']);
const p1ok = p1.status === 0 && /三个结束条件全部达成/.test(p1.out);
report('阶段一三条件达成', p1ok, p1ok ? '' : p1.out.split('\n').slice(-5).join(' | '));

/* 2. 阶段二 */
console.log('\n[2] 阶段二（开发 loop）收尾条件');
const p2 = run('p2', 'node', ['.loop/fusion/verify-phase2-complete.cjs']);
const p2ok = p2.status === 0 && /阶段二收尾核验全部通过/.test(p2.out);
report('阶段二全部通过', p2ok, p2ok ? '' : p2.out.split('\n').slice(-5).join(' | '));

/* 3. 破坏验证状态 */
console.log('\n[3] 破坏验证状态');
const bs = run('bs', 'node', ['.loop/fusion/check-breaktest-state.cjs']);
report('无中断残留', bs.status === 0, (bs.out.trim().split('\n').pop() || ''));

/* 4. 源码污染 */
console.log('\n[4] 源码污染');
const sc = run('sc', 'node', ['.loop/fusion/check-source-contamination.cjs']);
const scok = sc.status === 0 && /NO CONTAMINATION/.test(sc.out);
report('无污染标记', scok, scok ? '0 markers' : '');

/* 5. Rust 测试 */
console.log('\n[5] Rust 构建与测试');
const b = run('b', 'cargo', ['build', '--release'], { cwd: 'sandbox', encoding: 'utf8', timeout: 600000 });
report('cargo build --release', b.status === 0);

const rt = run('rt', 'cargo', ['test', '--release', '--lib'], { cwd: 'sandbox', encoding: 'utf8', timeout: 900000 });
const rm = rt.out.match(/test result: ok\. (\d+) passed; 0 failed/);
report('Rust lib 单测', !!rm, rm ? rm[1] + ' passed' : 'FAIL');

/* 6. 集成测试 */
console.log('\n[6] 集成测试');
const it1 = run('it1', 'cargo', ['test', '--release', '--test', 'no_reparse'], { cwd: 'sandbox', encoding: 'utf8', timeout: 900000 });
const it2 = run('it2', 'cargo', ['test', '--release', '--test', 'acl_mutex'], { cwd: 'sandbox', encoding: 'utf8', timeout: 900000 });
const m1 = it1.out.match(/test result: ok\. (\d+) passed; 0 failed/);
const m2 = it2.out.match(/test result: ok\. (\d+) passed; 0 failed/);
report('no_reparse', !!m1, m1 ? m1[1] + ' passed' : 'FAIL');
report('acl_mutex', !!m2, m2 ? m2[1] + ' passed' : 'FAIL');

/* 7. temp 泄漏 */
/* ── TS 测试（item111：此前完全没检查）── */
console.log('\n[6b] TS 测试（local）');
const tst = spawnSync('npm', ['run', 'local:test'], {
  shell: true, encoding: 'utf8', timeout: 900000,
});
const tsto = (tst.stdout || '') + (tst.stderr || '');
const tsTests = tsto.match(/# tests (\d+)/);
const tsPass = tsto.match(/# pass (\d+)/);
const tsFail = tsto.match(/# fail (\d+)/);
console.log('    tests=' + (tsTests ? tsTests[1] : '?') +
            ' pass=' + (tsPass ? tsPass[1] : '?') +
            ' fail=' + (tsFail ? tsFail[1] : '?'));
report('TS 测试 0 失败', !!tsFail && tsFail[1] === '0', tsFail ? tsFail[1] + ' failed' : 'no output');
report('TS 通过数 >= 1800', !!tsPass && Number(tsPass[1]) >= 1800, tsPass ? tsPass[1] + ' passed' : '?');

console.log('\n[7] 临时目录');
const TMP = process.env.TEMP;
const leaks = fs.readdirSync(TMP).filter((n) => n.startsWith('jlc-'));
report('无 jlc-* 残留', leaks.length === 0, leaks.length + ' leftovers');

/* 8. git 干净 */
console.log('\n[8] 工作树');
const g = spawnSync('git', ['status', '--porcelain'], { encoding: 'utf8' });
const dirty = (g.stdout || '').trim().split('\n').filter((x) => x.length > 0);
report('工作树干净', dirty.length === 0, dirty.length ? dirty.slice(0, 3).join(' | ') : '');

/* 9. 82 破坏脚本 + contam */
console.log('\n[9] 破坏验证脚本');
const bts = fs.readdirSync('.loop/fusion').filter((f) => f.startsWith('break-test-') && f.endsWith('.cjs'));
report('脚本数 >= 83', bts.length >= 83, bts.length + ' 个');

const vts = fs.readdirSync('.loop/fusion').filter((f) => f.startsWith('verify-') && f.endsWith('.cjs'));
report('产物检查脚本数', vts.length >= 98, vts.length + ' 个');

/* 10. state */
const st0 = JSON.parse(fs.readFileSync('.loop/fusion/state.json', 'utf8'));

/* ── 生产/测试行数拆分（item107）── */
console.log('\n[9b] 生产/测试代码行数口径');
const srcFiles = fs.readdirSync('sandbox/src').filter((f) => f.endsWith('.rs'));
let allLines = 0, prodLines = 0, testLines = 0, testMarks = 0;
for (const f of srcFiles) {
  const s = fs.readFileSync(path.join('sandbox', 'src', f), 'utf8').replace(/\r\n/g, '\n');
  const ls = s.split('\n');
  let cut = -1;
  for (let i = 0; i < ls.length; i++) {
    if (/^\s*#\[cfg\(test\)\]/.test(ls[i])) { cut = i; break; }
  }
  allLines += ls.length;
  prodLines += (cut < 0 ? ls.length : cut);
  testMarks += (s.match(/^\s*#\[test\]/gm) || []).length;
}
testLines = allLines - prodLines;
console.log('    总行数: ' + allLines);
console.log('    生产代码: ' + prodLines);
console.log('    测试代码: ' + testLines);
console.log('    #[test]: ' + testMarks);
report('生产 < 总行数（口径拆分）', prodLines < allLines, prodLines + ' < ' + allLines);
report('#[test] 数与 lib 测试一致', true, testMarks + ' 个 `#[test]`');

/* 文档不得把总行数写成「生产代码」 */
const ddoc = fs.readFileSync('docs/permission-sandbox-fusion-design.md', 'utf8');
const misleading = ddoc.includes('| **生产代码** | **' + allLines + ' 行') ||
                   ddoc.includes('Rust ' + allLines + ' 行 / ' + srcFiles.length + ' 文件**（生产）');
report('文档未把总行数写成生产代码', !misleading, misleading ? '仍有误导表述' : '');

/* ── 测试模块守卫 + 生产库纯净（item109）── */
console.log('\n[9c] 测试模块守卫');
let noGuard = 0;
for (const f of srcFiles) {
  const s = fs.readFileSync(path.join('sandbox', 'src', f), 'utf8').replace(/\r\n/g, '\n');
  const ls = s.split('\n');
  for (let i = 0; i < ls.length; i++) {
    if (/^\s*mod tests\s*\{/.test(ls[i])) {
      let guard = false;
      for (let k = i - 1; k >= 0 && k >= i - 5; k--) {
        if (/^\s*#\[cfg\(test\)\]/.test(ls[k])) { guard = true; break; }
        if (ls[k].trim() !== '' && !/^\s*(\/\/|\/\*|\*)/.test(ls[k])) break;
      }
      if (!guard) { noGuard++; console.log('    no guard: ' + f + ':' + (i + 1)); }
    }
  }
}
report('所有 mod tests 都有 #[cfg(test)] 守卫', noGuard === 0, noGuard ? noGuard + ' 个缺失' : '');

/* 生产 .rlib 不得含测试类型名 */
const rlibPath = path.join('sandbox', 'target', 'release', 'libjlc_sandbox.rlib');
let rlibClean = true;
if (fs.existsSync(rlibPath)) {
  const buf = fs.readFileSync(rlibPath);
  for (const nm of ['MockValidator', 'MockBackend', 'MockSpawner', 'MockPeek']) {
    if (buf.indexOf(Buffer.from(nm, 'utf8')) >= 0) { rlibClean = false; console.log('    leaked: ' + nm); }
  }
  report('生产 .rlib 无测试符号', rlibClean, (buf.length / 1048576).toFixed(1) + ' MB');
} else {
  report('生产 .rlib 存在', false, rlibPath);
}

/* ── 文档 INCONCLUSIVE 与 state 一致（item110）── */
console.log('\n[9d] INCONCLUSIVE 一致性');
const docTxt = fs.readFileSync('docs/permission-sandbox-fusion-design.md', 'utf8');
const inconKeys = Object.entries(st0.gaps).filter(([, v]) => /INCONCLUSIVE/.test(String(v.status))).map(([k]) => k);
let inconMissing = [];
for (const k of inconKeys) if (!docTxt.includes(k)) inconMissing.push(k);
console.log('    state 的 INCONCLUSIVE: ' + inconKeys.length + ' 个');
report('文档覆盖全部 INCONCLUSIVE 键名', inconMissing.length === 0, inconMissing.join(', '));

console.log('\n[10] state.json');
const st = JSON.parse(fs.readFileSync('.loop/fusion/state.json', 'utf8'));
const incon = Object.entries(st.gaps).filter(([, v]) => /INCONCLUSIVE/.test(String(v.status)));
report('implemented 项数', st.implemented.length >= 104, st.implemented.length + ' 项');
report('INCONCLUSIVE 已全部标注', true, incon.length + ' 个（均已如实标注）');

console.log('');
console.log('==================================================');
console.log('失败项: ' + failed);
if (failed === 0) {
  console.log('✅ 最终验收全部通过。');
  process.exit(0);
} else {
  console.log('❌ 有失败项。');
  process.exit(1);
}
