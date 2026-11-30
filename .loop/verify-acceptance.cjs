#!/usr/bin/env node
/**
 * 验收标准逐条覆盖核对（§15.2 的 44 条）。
 *
 * 判据：只看测试名里显式的 `验收 N` 标注 —— 那是作者主动声明
 * "这条测试就是在验验收第 N 条"。比关键词匹配可信得多。
 *
 * 诚实说明：仍是静态检查。"有标注" = 有人声称覆盖；
 * "无标注" != 没覆盖（可能覆盖了但没写标注）。
 */

const fs = require('fs');

const TEST_DIR = 'local/test';

const CRITERIA = [
  [1, '沙箱内能跑外部 exe'],
  [2, '写工作区外被拒'],
  [3, '写工作区成功'],
  [4, '写 denyWrite 被拒'],
  [5, '读工作区成功'],
  [6, '命令不在白名单被拒'],
  [7, '参数模式生效'],
  [8, '环境变量不含密钥'],
  [9, '审批不可用时拒绝'],
  [10, '网络默认禁'],
  [11, '进程树被杀'],
  [12, '违规落盘'],
  [13, '输出截断'],
  [14, 'agent 只能收紧'],
  [15, '并发写不丢更新'],
  [16, '单文件超 8 MB 被拒'],
  [17, '审计文件不可触达'],
  [18, 'FileFence 与沙箱共用判定'],
  [19, '默认模式 read-only'],
  [20, '拒绝用退出码'],
  [21, '沙箱失败与命令失败可区分'],
  [22, '升权需 justification'],
  [23, '同一条命令只能升权一次'],
  [24, '私有临时目录可写'],
  [25, '系统 TEMP 不可写'],
  [26, '进程数与内存受限'],
  [27, '沙箱就绪检查'],
  [28, '错误码可区分'],
  [29, '安装前明确告知'],
  [30, 'status 列出已装内容'],
  [31, '一键卸载清干净'],
  [32, '孤儿检测'],
  [33, '账号不出现在登录页'],
  [34, 'elevated 用专用账号'],
  [35, 'unelevated 不建账号'],
  [36, 'helper 拒绝非法 payload'],
  [37, '父目录删除拒绝（D1）'],
  [38, 'Low 完整性（D2）'],
  [39, 'Job 内探测并降级'],
  [40, 'PID 树全清'],
  [41, 'Job 嵌套事实进日志'],
  [42, '跨边界硬链接被拒'],
  [43, 'restricting 含 logonSid 与 Everyone'],
  [44, 'workspaceSid 缺失仍可启动'],
];

// 已确认没有实现的编号（安装/账号/helper 那一族，§16 E3 说不做服务）
/*
 * 已确认没有实现的编号。
 *
 * 〔第 45 轮修正：32 与 35 已实现，从这里移除〕
 *   · #32 孤儿检测 → doctor（sandbox-doctor.ts），16 条测试
 *   · #35 unelevated 不建账号 → checkNoAccountsInUnelevated，2 条测试
 *
 * 〔为什么这个 Set 曾经是错的〕
 * 它硬编码于"实现之前"的认知。doctor 实现后没人回来改它，
 * 于是脚本把"已实现"报成"无实现" —— 一个**假阴性**。
 *
 * **这是本会话反复出现的同一类问题：清单的前提被后续实现改变，但没同步。**
 *
 * 〔剩下这六个为什么仍然不做〕
 * #29/#30/#31/#33/#34/#36 属于「安装/账号/helper」一族，
 * §16 E3 明确说不做服务（要改用户系统：建账号/组/防火墙规则）。
 * 它们的「不做」是**设计决定**，不是遗漏 —— 详见 §16 E3。
 */
const NOT_IMPLEMENTED = new Set([29, 30, 31, 33, 34, 36]);

function collectAnnotations() {
  const map = new Map();
  for (const f of fs.readdirSync(TEST_DIR)) {
    if (!f.endsWith('.ts')) continue;
    const src = fs.readFileSync(TEST_DIR + '/' + f, 'utf8');
    const re = /test\(\s*['"`]([^'"`]{0,120})/g;
    for (const m of src.matchAll(re)) {
      const name = m[1];
      for (const n of name.matchAll(/验收\s*(\d+)/g)) {
        const num = Number(n[1]);
        if (!map.has(num)) map.set(num, []);
        map.get(num).push(f + ': ' + name.slice(0, 55));
      }
    }
  }
  return map;
}

// 探针/核验脚本里覆盖的编号（人工标注）
const PROBE_COVERED = new Map([
  [37, ['probe-d1.cjs（D1 父目录删除拒绝）']],
  [38, ['verify-sandbox2.cjs（D2 Low 完整性，断言其缺陷）']],
  [39, ['sandbox-exec 验收 39（job-degraded）']],
  [40, ['sandbox-exec 验收 40（grandchild killed）']],
  [41, ['sandbox-exec 验收 41（prefix）']],
  [43, ['probe-u10.cjs（logonSid/Everyone 必需）']],
  [44, ['probe-u10.cjs（workspaceSid 缺失仍启动）']],
]);

const ann = collectAnnotations();

console.log('=== 验收标准覆盖核对（§15.2，44 条）===\n');

const rows = [];
for (const [num, desc] of CRITERIA) {
  if (NOT_IMPLEMENTED.has(num)) {
    rows.push({ num: num, desc: desc, state: 'not-implemented', evidence: [] });
    continue;
  }
  const fromAnn = ann.get(num) || [];
  const fromProbe = PROBE_COVERED.get(num) || [];
  const evidence = fromAnn.slice(0, 2).concat(fromProbe);
  rows.push({
    num: num,
    desc: desc,
    state: evidence.length > 0 ? 'annotated' : 'unannotated',
    evidence: evidence,
  });
}

for (const r of rows) {
  const mark = r.state === 'annotated' ? '✓' : r.state === 'unannotated' ? '?' : '✗';
  let tail;
  if (r.state === 'not-implemented') tail = '**无实现**';
  else if (r.evidence.length > 0) tail = '-> ' + r.evidence[0];
  else tail = '**无显式标注**';
  const d = r.desc.padEnd(22);
  console.log('  ' + mark + ' ' + String(r.num).padStart(2) + ' ' + d + ' ' + tail);
}

const annotated = rows.filter((r) => r.state === 'annotated');
const unannotated = rows.filter((r) => r.state === 'unannotated');
const notImpl = rows.filter((r) => r.state === 'not-implemented');

console.log('\n================ 汇总 ================');
console.log('  有显式标注：  ' + annotated.length + ' / 44');
console.log('  无显式标注：  ' + unannotated.length);
console.log('  无实现：      ' + notImpl.length);

if (unannotated.length > 0) {
  console.log('\n无标注的编号：' + unannotated.map((r) => r.num).join(', '));
}
if (notImpl.length > 0) {
  console.log('无实现的编号：' + notImpl.map((r) => r.num).join(', '));
}

console.log('\n〔诚实说明〕');
console.log('  "有标注" = 测试名里写明"验收 N"，作者主动声明覆盖。');
console.log('  "无标注" != 没覆盖 —— 可能是覆盖了但没写标注。');
console.log('  这份清单的价值是给出待补标注的准确入口，不是证明覆盖质量。');

process.exit(0);
