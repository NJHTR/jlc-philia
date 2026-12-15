/**
 * 破坏验证：MCP（A39–A44）。
 *
 * 用法：node .loop/fusion/break-mcp.cjs
 */

const fs = require('fs');
const { execSync } = require('child_process');

const TARGET = 'local/src/mcp.ts';
const BACKUP = '.loop/fusion/.break-mcp.backup';

/*
 * ★ 自愈：上次跑被中断会留下破坏残留。
 * 若备份存在且与当前内容不同 → 说明上次没还原干净，先恢复。
 */
if (fs.existsSync(BACKUP)) {
  const backup = fs.readFileSync(BACKUP, 'utf8');
  const current = fs.readFileSync(TARGET, 'utf8');
  if (backup !== current) {
    fs.writeFileSync(TARGET, backup, 'utf8');
    console.log('（自愈）检测到上次中断的残留破坏，已从备份恢复\n');
  }
}

const ORIG = fs.readFileSync(TARGET, 'utf8');
const ORIG_LEN = Buffer.byteLength(ORIG, 'utf8');
/* 开跑即写备份 —— 即使本次被中断，下次能自愈 */
fs.writeFileSync(BACKUP, ORIG, 'utf8');

const Q = String.fromCharCode(39);

const BREAKS = [
  {
    name: '1 resolveCatalog 改写 id（破坏「不改身份」）',
    find: '      id: d.id,',
    replace: '      id: d.id.toLowerCase(),',
    expect: '身份',
  },
  {
    name: '2 重复 id 不检查（后者覆盖）',
    find: '    if (seen.has(d.id)) {',
    replace: '    if ((false as boolean) && seen.has(d.id)) {',
    expect: '重复',
  },
  {
    name: '3 空 id 不检查',
    find: "    if (!d.id.trim()) {",
    replace: '    if ((false as boolean)) {',
    expect: 'id 为空',
  },
  {
    name: '4 http 缺 url 不检查',
    find: "    if (d.transport === 'http' && (d.url === undefined || d.url === '')) {",
    replace: "    if ((false as boolean) && d.transport === 'http') {",
    expect: '缺 url',
  },
  {
    name: '5 stdio 缺 command 不检查',
    find: "    if (d.transport === 'stdio' && (d.command === undefined || d.command.length === 0)) {",
    replace: "    if ((false as boolean) && d.transport === 'stdio') {",
    expect: '缺 command',
  },
  {
    name: '6 exposure 默认是 hidden（不是 visible）',
    find: "      exposure: d.exposure ?? 'visible',",
    replace: "      exposure: d.exposure ?? 'hidden',",
    expect: 'visible',
  },
  {
    name: '7 visibleServers 不过滤',
    find: "  return catalog.servers.filter((s) => (s.exposure ?? 'visible') === 'visible');",
    replace: '  return catalog.servers;',
    expect: 'visible',
  },
  {
    name: '8 bindCatalog 不按服务器过滤工具',
    find: '    const list = toolsByServer[s.id] ?? [];',
    replace: '    const list = Object.values(toolsByServer).flat();',
    expect: '工具',
  },
  {
    name: '9 untrusted 不要求审批（fail open）',
    find: "  const requireApproval = server.trust !== 'trusted';",
    replace: '  const requireApproval = false;',
    expect: 'untrusted',
  },
  {
    name: '10 prepareCall 不改 args（丢参数）',
    find: '      params: { name: toolName, arguments: args },',
    replace: '      params: { name: toolName, arguments: undefined },',
    expect: 'q',
  },
  {
    name: '11 工具名不加服务器前缀（重名冲突）',
    find: '      name: `mcp_${sanitize(serverId)}_${sanitize(tool.name)}`,',
    replace: '      name: sanitize(tool.name),',
    expect: '前缀',
  },
  {
    name: '12 sanitize 不替换非法字符',
    find: "  const cleaned = raw.toLowerCase().replace(/[^a-z0-9_]/g, '_');",
    replace: '  const cleaned = raw;',
    expect: '清洗',
  },
  {
    name: '13 sanitize 不修正数字开头',
    find: "  return /^[a-z]/.test(cleaned) ? cleaned : `x${cleaned}`;",
    replace: '  return cleaned;',
    expect: '首字符',
  },
  {
    name: '14 隐藏服务器仍进工具列表',
    find: "    if ((server.exposure ?? 'visible') !== 'visible') continue;",
    replace: '    if ((false as boolean)) continue;',
    expect: '隐藏',
  },
  {
    name: '15 保守映射：idempotent 变成 true',
    find: '      idempotent: false,',
    replace: '      idempotent: true,',
    expect: '幂等',
  },
  {
    name: '16 保守映射：sideEffect 变成 none',
    find: "      sideEffect: 'irreversible',",
    replace: "      sideEffect: 'none',",
    expect: '副作用',
  },
  {
    name: '17 保守映射：并发安全变成 true',
    find: '      isConcurrencySafe: () => false,',
    replace: '      isConcurrencySafe: () => true,',
    expect: '并发',
  },
  {
    name: '18 workspace 变成 write（错声称需要工作区）',
    find: "        workspace: 'none',",
    replace: "        workspace: 'write',",
    expect: 'workspace',
  },
  {
    name: '19 toToolDefinitions 不设 requireApproval',
    find: '        requireApproval: server.trust !== ' + Q + 'trusted' + Q + ',',
    replace: '        requireApproval: false,',
    expect: 'requireApproval',
  },
  {
    name: '20 checkTrust 精确匹配失效',
    find: '    } else if (host === r) {',
    replace: '    } else if ((false as boolean)) {',
    expect: '精确',
  },
  {
    name: '21 checkTrust 后缀匹配被骗（evil-example.com 命中）',
    find: '      if (host === suffix || host.endsWith(r)) {',
    replace: '      if (host.endsWith(suffix)) {',
    expect: 'evil',
  },
  {
    name: '22 checkTrust 非法 url 放行',
    find: "    return { allowed: false, reason: `url 不是合法地址：${server.url}` };",
    replace: '    return { allowed: true, reason: "跳过校验" };',
    expect: '合法地址',
  },
  {
    name: '23 toLocalSchema 恒回落（不转换）',
    find: '  const converted = tryConvert(raw);',
    replace: '  const converted = undefined as JsonSchema | undefined;',
    expect: '转换',
  },
  {
    name: '24 toLocalSchema 丢弃 enum',
    find: "        out.enum = s['enum'] as string[];",
    replace: '        /* 破坏：丢 enum */',
    expect: 'enum',
  },
  {
    name: '25 output schema 丢掉 type（不再是 object）',
    find: "      output: { type: 'object', properties: {} },",
    replace: "      output: { properties: {} } as unknown as JsonSchema,",
    expect: 'output',
  },
];

const HARMLESS = [
  {
    name: '无害1：加注释',
    find: '// ── 声明 ──────────────────────────────────────────',
    replace: '// ── 声明（无害改动：加注释）──────────────────────',
  },
  {
    name: '无害2：行尾注释',
    find: '    seen.add(d.id);',
    replace: '    seen.add(d.id); /* 等价 */',
  },
];

function parse(out) {
  const pass = /# pass (\d+)/.exec(out);
  const fail = /# fail (\d+)/.exec(out);
  return {
    ok: (fail ? Number(fail[1]) : 1) === 0,
    pass: pass ? Number(pass[1]) : -1,
    fail: fail ? Number(fail[1]) : -1,
    out,
  };
}

function runTests() {
  try {
    return parse(execSync('npm run local:test', {
      cwd: process.cwd(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    }));
  } catch (e) {
    return parse(String(e.stdout || '') + String(e.stderr || ''));
  }
}

function restore() {
  fs.writeFileSync(TARGET, ORIG, 'utf8');
  if (Buffer.byteLength(fs.readFileSync(TARGET, 'utf8'), 'utf8') !== ORIG_LEN) {
    throw new Error('还原后长度不符 —— 中止');
  }
}

console.log('=== 破坏验证：MCP ===\n');

const base = runTests();
console.log('基线: pass=' + base.pass + ' fail=' + base.fail + (base.ok ? '  OK' : '  FAIL'));
if (!base.ok) { console.log('基线不绿，中止。'); process.exit(1); }
console.log('');

let caught = 0, missed = 0, compileErrors = 0;

for (const b of BREAKS) {
  if (!ORIG.includes(b.find)) { console.log('ANCHOR-MISSING ' + b.name); continue; }
  fs.writeFileSync(TARGET, ORIG.replace(b.find, b.replace), 'utf8');
  const r = runTests();
  restore();
  if (r.pass === -1 && r.fail === -1) { compileErrors++; console.log('COMPILE-ERROR ' + b.name); }
  else if (r.fail > 0) { caught++; console.log('CAUGHT ' + b.name + ' fail=' + r.fail); }
  else { missed++; console.log('MISSED ' + b.name); }
}

console.log('\n=== 无害改动（不该误报）===\n');
let falsePositives = 0;
for (const h of HARMLESS) {
  if (!ORIG.includes(h.find)) { console.log('ANCHOR-MISSING ' + h.name); continue; }
  fs.writeFileSync(TARGET, ORIG.replace(h.find, h.replace), 'utf8');
  const r = runTests();
  restore();
  if (r.ok) console.log('OK ' + h.name);
  else { falsePositives++; console.log('FALSE-POSITIVE ' + h.name + ' fail=' + r.fail); }
}

const final = runTests();
console.log('\n=== 汇总 ===');
console.log('破坏 ' + BREAKS.length + ' | 抓到 ' + caught + ' | 漏 ' + missed + ' | 编译错 ' + compileErrors);
console.log('无害误报 ' + falsePositives);
console.log('还原后 pass=' + final.pass + ' fail=' + final.fail + (final.ok ? '  OK' : '  FAIL'));

const allGood = missed === 0 && compileErrors === 0 && falsePositives === 0 && final.ok;
console.log('\n' + (allGood ? 'BREAK-TEST OK' : 'BREAK-TEST FAILED'));
/* 跑完了就删备份（下次不需要自愈） */
try { fs.rmSync(BACKUP, { force: true }); } catch { /* 忽略 */ }
process.exit(allGood ? 0 : 1);
