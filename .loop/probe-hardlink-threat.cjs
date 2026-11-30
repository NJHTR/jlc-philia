const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');

const EXE = path.join(__dirname, '..', 'sandbox', 'target', 'release', 'jlc-sandbox.exe');

/*
 * ══════════════════════════════════════════════════
 * 威胁模型分析：agent **自己**能不能造出这个硬链接？
 * ══════════════════════════════════════════════════
 *
 * 上一轮探针证明了：**预置的**硬链接可以被沙箱内写入。
 * 但那要求链接"已经在工作区里"。
 *
 * 关键问题：**agent 能不能自己在沙箱内造出来？**
 *   · 能 → 真漏洞（攻击者自给自足）
 *   · 不能 → 需要"外部预先放置"，威胁模型不同
 */

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hl2-'));
const ws = path.join(tmp, 'ws');
fs.mkdirSync(ws, { recursive: true });

const outside = path.join(tmp, 'victim.txt');
fs.writeFileSync(outside, 'VICTIM', 'utf8');

const pol = path.join(tmp, 'p.json');
fs.writeFileSync(pol, JSON.stringify({ write_scope: 'workspace', workspace: ws }, null, 2));

const tryLink = (from, to, label) => {
  const r = spawnSync(
    EXE,
    ['--policy', pol, '--', process.execPath, '-e',
      `try{require('fs').linkSync(${JSON.stringify(from)},${JSON.stringify(to)});console.log('LINKED')}catch(e){console.log('DENIED:'+e.code)}`],
    { encoding: 'utf8', timeout: 60000 },
  );
  const created = fs.existsSync(to);
  console.log(`\n${label}`);
  console.log('  stdout:', r.stdout.trim());
  console.log('  文件被创建:', created);
  return created;
};

console.log('=== agent 能否自己造跨边界硬链接 ===\n');
console.log('工作区:', ws);
console.log('受害者（工作区外）:', outside);

// ① 从工作区外 link 到工作区内
const a = tryLink(outside, path.join(ws, 'evil1.txt'), '① link(outside → inside/evil1.txt)');

// ② 从工作区内的文件 link 到工作区外（方向相反）
const insideFile = path.join(ws, 'normal.txt');
fs.writeFileSync(insideFile, 'normal', 'utf8');
const b = tryLink(insideFile, path.join(tmp, 'evil2.txt'), '② link(inside/normal.txt → outside/evil2.txt)');

console.log('\n=== 判读 ===');
console.log('① 造链接（工作区内创建指向外部）:', a ? '**成功** → agent 可自给自足' : '被拒 → 需要外部预置');

// ③ 若 ① 被拒，那"预置链接"威胁模型是什么？
console.log('\n③ 若 ① 被拒，威胁模型是：');
console.log('   工作区里**本来就有**一个跨边界硬链接（谁放的？）');
console.log('   · git checkout 可能带入？');
console.log('   · 用户手工建的？');
console.log('   · 另一个无沙箱进程建的？');
console.log('   → 这些都不是 agent 自己能做到的，但也不是不可能。');

fs.rmSync(tmp, { recursive: true, force: true });
