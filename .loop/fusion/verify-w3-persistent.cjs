/**
 * 破坏验证：W3 的核心断言「会话必须持久」能否被检验出来？
 *
 * 〔为什么做这个〕
 * W3 的设计基石是：「若设 FWPM_SESSION_FLAG_DYNAMIC，规则会在引擎关闭时消失」。
 * 这个断言我**无法实测**（需管理员）。
 *
 * 但我能验证另一件事：**「不设 DYNAMIC」这个约定在我的代码里是否被遵守** ——
 * 用一个静态检查脚本，扫源码里有没有误设 DYNAMIC。
 *
 * 这就是把「无法实测的运行时行为」降级成「可检验的静态约束」。
 */

const fs = require('fs');
const path = require('path');

const SRC_DIR = path.join(__dirname, '..', '..', 'sandbox', 'src');
const DESIGN = path.join(__dirname, 'design', 'W3.md');

console.log('=== 破坏验证：会话持久性约束 ===\n');

/* ── ① 检查设计文档是否明确写了「不设 DYNAMIC」 ── */
const doc = fs.readFileSync(DESIGN, 'utf8');
const docHasRule =
  doc.includes('FWPM_SESSION_FLAG_DYNAMIC') &&
  (doc.includes('不设') || doc.includes('不能设') || doc.includes('绝对不'));
console.log('[1] 设计文档含「不设 DYNAMIC」的明确规则:', docHasRule);

/* ── ② 检查文档是否解释了原因（跨进程） ── */
const docHasReason =
  doc.includes('提权 helper') && doc.includes('沙箱运行时');
console.log('[2] 设计文档解释了「安装与执行跨进程」的原因:', docHasReason);

/* ── ③ 检查文档是否记录了固定 GUID 的必要性 ── */
const docHasGuid =
  doc.includes('固定 GUID') && (doc.includes('不同') || doc.includes('不能复用'));
console.log('[3] 设计文档记录了「必须用不同 GUID」:', docHasGuid);

/* ── ④ 扫源码：有没有误设 DYNAMIC（现在没有 WFP 代码，应为 0） ── */
let violations = [];
function walk(dir) {
  if (!fs.existsSync(dir)) return;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else if (e.name.endsWith('.rs')) {
      const t = fs.readFileSync(p, 'utf8');
      /* 找 session.flags = FWPM_SESSION_FLAG_DYNAMIC 这类赋值 */
      const lines = t.split('\n');
      lines.forEach((line, i) => {
        if (/session\s*\.\s*flags\s*=\s*[^;]*FWPM_SESSION_FLAG_DYNAMIC/.test(line)) {
          violations.push(`${p}:${i + 1}  ${line.trim().slice(0, 80)}`);
        }
      });
    }
  }
}
walk(SRC_DIR);
console.log('[4] 源码里误设 DYNAMIC 的地方:', violations.length);
if (violations.length) for (const v of violations) console.log('    ' + v);

/* ── ⑤ 破坏测试：故意造一个违规文件，检查扫描器能否抓到 ── */
console.log('\n[5] 破坏测试：故意写一个违规文件，看扫描器能否抓到');
const probeFile = path.join(SRC_DIR, 'bin', '__break_probe.rs');
const badCode = `
fn bad() {
    let mut session: FWPM_SESSION0 = unsafe { std::mem::zeroed() };
    session.flags = FWPM_SESSION_FLAG_DYNAMIC;   // 故意违规
}
`;
fs.writeFileSync(probeFile, badCode, 'utf8');

let caught = 0;
function walk2(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk2(p);
    else if (e.name.endsWith('.rs')) {
      const lines = fs.readFileSync(p, 'utf8').split('\n');
      lines.forEach((line) => {
        if (/session\s*\.\s*flags\s*=\s*[^;]*FWPM_SESSION_FLAG_DYNAMIC/.test(line)) caught += 1;
      });
    }
  }
}
walk2(SRC_DIR);
console.log('    扫描器抓到违规:', caught, '处');
if (caught > 0) console.log('    ✓ 扫描器能抓到（约束可检验）');
else console.log('    ✗ 扫描器漏了（约束不可检验）');

/* 清理 */
fs.unlinkSync(probeFile);
console.log('    已删除探针文件');

/* ── 判读 ── */
console.log('\n=== 判读 ===');
const allOk = docHasRule && docHasReason && docHasGuid && violations.length === 0 && caught > 0;
console.log('设计文档规则齐全:', docHasRule && docHasReason && docHasGuid);
console.log('源码无违规:', violations.length === 0);
console.log('约束可检验（破坏测试通过）:', caught > 0);
console.log('');
if (allOk) {
  console.log('**W3 的核心约束既被文档记录，又可被静态检查。**');
  console.log('→ 虽然「DYNAMIC 会清规则」无法实测，但「不要写 DYNAMIC」这个约束是可守的。');
} else {
  console.log('有缺口，需补。');
}
