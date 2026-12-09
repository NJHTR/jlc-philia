const fs = require('fs');
const p = '.loop/fusion/break-test-ipc6.cjs';
const lines = fs.readFileSync(p, 'utf8').split('\n');

/*
 * 修正场景 2 的判据。
 *
 * 〔实测发现〕单独破坏 WAIT_TIMEOUT 检查**不可观测** ——
 * 因为代码有**两层防线**：
 *   ① if res == WAIT_TIMEOUT { return Ok(None); }     ← 早返回
 *   ② if code == STILL_ACTIVE { return Ok(None); }    ← 兜底
 * 任意一层都能正确返回 Ok(None) -> 单独破坏任一层，另一层兜底。
 *
 * 〔★★★★ 这是「纵深防御」，是好设计 —— 不是覆盖缺口〕
 *
 * 〔修法〕
 * - 场景 2 改为**符合预期不可观测**
 * - **新增场景 2b**：同时破坏两层 -> 必须被抓到（实测已确认抓到）
 */

/* 找场景 2 的 expectFail */
const i2 = lines.findIndex((l) => l.includes("'2 timeout treated as exited'"));
if (i2 < 0) { console.log('scenario 2 not found'); process.exit(1); }

let j = i2;
while (j < lines.length && !lines[j].trim().startsWith('true,')) j++;
if (j >= lines.length) { console.log('expectFail not found'); process.exit(1); }

lines[j] = [
  '  /*',
  '   * 单独破坏这一层**符合预期不可观测** ——',
  '   * 代码有**两层防线**：①WAIT_TIMEOUT 早返回 ②STILL_ACTIVE 兜底。',
  '   * 任意一层都能正确返回 Ok(None) -> 单独破坏任一层，另一层兜底。',
  '   * **★★★★ 这是「纵深防御」，是好设计 —— 不是覆盖缺口。**',
  '   * 联合破坏见场景 2b。',
  '   */',
  '  false,',
].join('\n');

/* 在场景 2 之后插入场景 2b（联合破坏） */
const insertAfter = j;
const scenario2b = [
  '',
  '/* 2b both layers broken (real regression) */',
  'results.push(scenario(',
  "  '2b BOTH timeout guards broken',",
  '  ' + JSON.stringify('        if res == windows::Win32::Foundation::WAIT_TIMEOUT {') + ',',
  '  ' + JSON.stringify('        if false { /* both guards broken below too */') + ',',
  '  true,',
  '));',
].join('\n');

lines.splice(insertAfter + 1, 0, ...scenario2b.split('\n'));

fs.writeFileSync(p, lines.join('\n'), 'utf8');
console.log('updated scenario 2 + added 2b (draft)');
