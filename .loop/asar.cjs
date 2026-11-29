const fs = require('fs');
const buf = fs.readFileSync('C:/Users/NJHTR/DeepSeekHarness/resources/app.asar');
const headerSize = buf.readUInt32LE(12);
const json = JSON.parse(buf.slice(16, 16 + headerSize).toString('utf8'));
const dataStart = 16 + headerSize;

const files = [];
(function walk(node, prefix) {
  for (const k of Object.keys(node.files || {})) {
    const v = node.files[k];
    const p = prefix + '/' + k;
    if (v.files) walk(v, p);
    else files.push({ path: p, offset: Number(v.offset), size: v.size });
  }
})(json, '');

function read(pathStr) {
  const hit = files.find((f) => f.path === pathStr);
  if (!hit) return null;
  return buf.slice(dataStart + hit.offset, dataStart + hit.offset + hit.size).toString('utf8');
}

const target = process.argv[2];
const limit = Number(process.argv[3] ?? 4000);
const text = read(target);
if (text === null) {
  console.log('未找到: ' + target);
  process.exit(1);
}
console.log(text.slice(0, limit));
