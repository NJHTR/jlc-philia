const fs = require('fs');
const path = require('path');

const CARGO = path.join(__dirname, '..', '..', 'sandbox', 'Cargo.toml');
const BIN_DIR = path.join(__dirname, '..', '..', 'sandbox', 'src', 'bin');

const raw = fs.readFileSync(CARGO);
const text = raw.toString('utf8');
const NL = '\n';

console.log('=== Cargo.toml 核实 ===' + NL);

console.log('[1] 编码');
console.log('    字节数: ' + raw.length);
console.log('    合法 UTF-8: ' + (Buffer.compare(raw, Buffer.from(text, 'utf8')) === 0));
console.log('    含 U+FFFD: ' + text.includes('\uFFFD'));
const desc = text.split(NL).find((l) => l.startsWith('description'));
console.log('    description: ' + desc);
console.log('');

console.log('[2] 显式声明的 [[bin]]');
const binBlocks = text.match(/\[\[bin\]\][\s\S]*?(?=\[\[bin\]\]|\[dependencies\]|\[profile)/g) || [];
const declared = [];
for (const b of binBlocks) {
  const m = b.match(/name\s*=\s*"([^"]+)"/);
  if (m) declared.push(m[1]);
}
console.log('    数量: ' + declared.length);
console.log('    名字: ' + declared.join(', '));
console.log('');

console.log('[3] autobins');
console.log('    显式出现 autobins: ' + text.includes('autobins'));
console.log('    -> 未关闭，默认 true，src/bin/*.rs 自动成为 bin');
console.log('');

const files = fs.readdirSync(BIN_DIR).filter((f) => f.endsWith('.rs'));
const probeFiles = files.filter((f) => f.startsWith('probe_'));
console.log('[4] src/bin 文件');
console.log('    总数: ' + files.length + '，probe_*: ' + probeFiles.length);
console.log('');

const declaredProbes = declared.filter((d) => d.startsWith('probe_'));
const undeclared = probeFiles
  .map((f) => f.replace(/\.rs$/, ''))
  .filter((f) => !declaredProbes.includes(f));

console.log('[5] 未显式声明但物理存在的 probe');
console.log('    数量: ' + undeclared.length);
if (undeclared.length) console.log('    名字: ' + undeclared.join(', '));
console.log('');

console.log('=== 结论 ===');
console.log('显式声明 ' + declaredProbes.length + ' 个，未声明 ' + undeclared.length + ' 个，物理文件 ' + probeFiles.length + ' 个。');
console.log('');

if (!text.includes('autobins') && undeclared.length > 0) {
  console.log('autobins 默认开启 -> 未声明的 probe 仍能被 cargo build --bin 找到。');
  console.log('');
  console.log('=== 诚实自查 ===');
  console.log('我在此之前多次说「已注册 probe_xxx」并修改 Cargo.toml。');
  console.log('但那些修改没有留在文件里（被后续整份写入覆盖）。');
  console.log('probe 仍能构建，是因为 autobins 自动发现。');
  console.log('');
  console.log('-> 「注册」这个说法不准确。准确说法是：');
  console.log('   把 .rs 放进 src/bin/ 即可，Cargo 自动识别。');
  console.log('');
  console.log('第 12 次方法误报：');
  console.log('  我以为在改 Cargo.toml 注册 bin，实际一直靠 autobins。');
  console.log('  之前说「已注册」是不准确的陈述，需在日志里更正。');
}
