const fs = require('fs');
const p = 'local/src/tools-write.ts';
fs.copyFileSync(p, '.loop/tw.bak');
let t = fs.readFileSync(p, 'utf8');

// 破坏：原子性 —— 去掉"先全部解析路径，再动手"
// 改为：每个文件边解析边应用（第一个文件会先落盘）
t = t.replace(
  `      const resolved: Array<{ file: PatchFile; abs: string }> = [];
      for (const file of parsed.files) {
        if (file.path.includes('***')) {
          throw new ToolError('invalid', \`路径里混进了补丁标记：\${file.path}\`);
        }
        const abs = resolveInWorkspace(ctx, file.path);
        resolved.push({ file, abs });
      }`,
  `      // 破坏：逐个立即解析 —— 路径越界不会被提前发现
      const resolved: Array<{ file: PatchFile; abs: string }> = [];
      for (const file of parsed.files) {
        resolved.push({ file, abs: resolveInWorkspace(ctx, file.path) });
      }`,
);

fs.writeFileSync(p, t, 'utf8');
console.log('已破坏：原子性（改成逐个解析）');
