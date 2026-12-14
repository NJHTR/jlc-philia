const fs = require('fs');
const path = require('path');

// item105: 源码污染检测（防回归）
//
// 为什么需要这个脚本：
// 实测发现 sandbox/src/win_quote.rs:30 有 "harmless" 标记提交进 HEAD ——
// 来自 break-test-winq 的「无害改动」场景：它改源码 -> 跑测试 -> 恢复，
// 但恢复时写回的是已改动的版本 -> 污染进入提交。
//
// 危害：这类残留不会让测试失败（确实无害）-> 无人发现 ->
// 但它是破坏验证的赃物，长期累积会让源码越来越脏，
// 且掩盖「恢复逻辑有 bug」这个真实问题。
//
// 本脚本做什么：扫描 sandbox/src、sandbox/tests、local/src、local/test，
// 找破坏验证会留下的标记 -> 有则退出码 1。

const ROOT = path.join(__dirname, '..', '..');
const DIRS = [
  path.join(ROOT, 'sandbox', 'src'),
  path.join(ROOT, 'sandbox', 'tests'),
  path.join(ROOT, 'local', 'src'),
  path.join(ROOT, 'local', 'test'),
];

// 破坏验证会留下的标记。
// 只匹配破坏标记，不匹配正常代码。
const HARMLESS_MARK = '/\\* harmless \\*/';
const PATTERNS = [
  { re: new RegExp(HARMLESS_MARK), why: '「无害改动」场景残留（break-test 赃物）' },
  { re: /\/\* 破坏/, why: '破坏注释残留' },
  { re: /if false \{/, why: '破坏短路残留' },
  { re: /Ok::<\(\), windows::core::Error>\(\(\)\)/, why: '破坏 CancelSynchronousIo 残留' },
  { re: /helper_pid\.wrapping_add\(1\)/, why: '破坏 session pid 残留' },
];

console.log('=== 源码污染检测（破坏验证赃物）===\n');

let hits = 0;
for (const d of DIRS) {
  if (!fs.existsSync(d)) continue;
  for (const f of fs.readdirSync(d)) {
    if (!/\.(rs|ts)$/.test(f)) continue;
    const p = path.join(d, f);
    const src = fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
    const lines = src.split('\n');
    for (let i = 0; i < lines.length; i++) {
      for (const pt of PATTERNS) {
        if (pt.re.test(lines[i])) {
          hits++;
          const rel = path.relative(ROOT, p);
          console.log('❌ ' + rel + ':' + (i + 1) + '  [' + pt.why + ']');
          console.log('   ' + lines[i].trim().slice(0, 120));
        }
      }
    }
  }
}

console.log('');
if (hits === 0) {
  console.log('✅ NO CONTAMINATION (0 markers)');
  console.log('');
  console.log('源码干净：没有破坏验证留下的标记。');
  process.exit(0);
} else {
  console.log('❌ CONTAMINATION DETECTED (' + hits + ' markers)');
  console.log('');
  console.log('修法：这些是 break-test 的赃物 -> 用 git checkout 恢复，或手动删除标记。');
  console.log('同时检查对应 break-test 的 restore 逻辑是不是写回了改动版。');
  process.exit(1);
}
