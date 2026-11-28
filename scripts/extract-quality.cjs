/**
 * 抽取质量统计（手动验收工具，不进 CI）。
 *
 * 〔为什么不在测试里〕它要调 20 次真模型（约 4 分钟、有成本），
 * 不适合每次跑测试都执行。但文档 §8.3 要求概率性行为跑 ≥20 次，
 * 所以需要一个**可重复执行**的入口——这个文件就是那个入口。
 *
 * 用法：
 *   node local/dist/src/... 不需要；直接：
 *   DEEPSEEK_API_KEY=sk-xxx node scripts/extract-quality.cjs
 *
 * 输出：逐场景的通过/拒绝数、拒绝码分布、空手而归计数。
 */

// 抽取质量统计：跑 20 次不同 episode 组合，统计通过率与拒绝码。
// 这是文档要求的概率性行为验证（≥20 次）。
const base = 'C:/Users/NJHTR/IdeaProjects/jl/local/dist/src/';
const { extractMemories } = require(base + 'memory-extract-run.js');

// 20 组不同的对话场景，覆盖：用户纠正、技术结论、空话诱导、噪音、混合
const SCENARIOS = [
  { name: '用户纠正(错误码)', eps: [
    ['a-code', '我把 ToolOutputError 的错误码从 invalid 改成 output_invalid 了。'],
    ['u-1', '以后改这种错误码语义的时候，先告诉我一声再动手，别改完才让我发现。'],
  ]},
  { name: '纯技术结论', eps: [
    ['a-code', 'grep 返回的 matches[].line 是 1-based，不是 0-based。'],
  ]},
  { name: '空话诱导', eps: [
    ['u-1', '记住一点：做事要注意细节，沟通很重要。'],
  ]},
  { name: '纯闲聊', eps: [
    ['u-1', '今天天气不错啊，适合出去走走。'],
    ['a-writer', '是啊，可惜我出不去。'],
  ]},
  { name: '用户纠正(文件范围)', eps: [
    ['a-code', '我顺手把 tools.ts 也重构了。'],
    ['u-1', '我说过只改 fsx.ts，别动其他文件。'],
  ]},
  { name: '失败教训', eps: [
    ['a-code', '我刚才那条命令超时了，因为用了 8000ms 的 timeout 但 grep 扫了 500 个文件。'],
  ]},
  { name: '边界声明', eps: [
    ['u-1', '你不能代表公司对外发函，这点要守住。'],
    ['a-code', '明白，遇到发函我会先问你。'],
  ]},
  { name: '数量阈值', eps: [
    ['a-code', '单条消息上限是 64KB，超过会被 appendMessage 拒绝。'],
  ]},
  { name: '偏好-格式', eps: [
    ['u-1', '回答我别写那么多分点，直接说结论就行。'],
    ['a-code', '好，以后先给结论。'],
  ]},
  { name: '混合噪音', eps: [
    ['u-1', '嗯。'],
    ['a-code', '收到。'],
    ['u-1', '算了没事，你先忙。'],
  ]},
  { name: '技术+纠正', eps: [
    ['a-code', '测试全过了，我直接提交了。'],
    ['u-1', '提交前要跑 vue-tsc，光跑测试不够。'],
  ]},
  { name: '重复任务模式', eps: [
    ['u-1', '再帮我查一下这个文件的头部注释。'],
    ['a-code', '已经查过三次了，每次都是同一份注释。'],
  ]},
  { name: '自我反省', eps: [
    ['a-code', '我这次又忘了先读文档就开始写代码，结果返工了两次。'],
  ]},
  { name: '空话+具体', eps: [
    ['u-1', '要细心。另外，验收单必须有审计审定金额字段。'],
  ]},
  { name: '冲突信息', eps: [
    ['u-1', '这个字段是必填的。'],
    ['u-1', '算了，这个字段其实可以不填。'],
  ]},
  { name: '长对话-工具序列', eps: [
    ['a-code', '我先读了文档，再看了 dsh 的源码，最后才动手。'],
    ['a-code', '结果发现 dsh 的 process-activity 已经做了分组，我直接复刻了。'],
  ]},
  { name: '单句噪音', eps: [
    ['u-1', '在吗'],
  ]},
  { name: '技术细节-易错', eps: [
    ['a-code', 'Intl.Segmenter 按字素切，slice 按码元切——后者会切坏 emoji。'],
  ]},
  { name: '用户偏好-时机', eps: [
    ['u-1', '你回复之前先看看有没有人在回，别人回了我就不用重复了。'],
    ['a-code', '好，我会先看通话记录。'],
  ]},
  { name: '综合场景', eps: [
    ['u-1', '改 FailureCode 前先问我。'],
    ['a-code', '好。顺便说一句，ToolOutputError 的构造参数是 invalid，和输出校验的 output_invalid 不一致。'],
    ['u-1', '嗯，那个也要统一。'],
  ]},
];

const cfg = {
  baseUrl: 'https://api.deepseek.com',
  apiKey: process.env.DEEPSEEK_API_KEY,
  model: 'deepseek-flash',
  thinking: true,
  reasoningEffort: 'high',
  timeoutMs: 120000,
  maxRetries: 0,
};

function toEpisodes(rows, idx) {
  return rows.map(([actorId, text], i) => ({
    conversationId: 'c1',
    seq: idx * 100 + i + 1,
    actorId,
    text,
    messageHash: 'h' + (idx * 100 + i + 1),
    ts: '2026-11-28T10:00:00Z',
  }));
}

(async () => {
  const stats = {
    runs: 0,
    errors: 0,
    admitted: 0,
    rejected: 0,
    failCodes: {},
    emptyRuns: 0,
    perRun: [],
  };

  for (let i = 0; i < SCENARIOS.length; i += 1) {
    const s = SCENARIOS[i];
    const eps = toEpisodes(s.eps, i);
    let r;
    try {
      r = await extractMemories(eps, { modelConfig: cfg });
    } catch (e) {
      stats.errors += 1;
      stats.perRun.push({ name: s.name, admitted: 0, rejected: 0, error: e.message });
      console.log(`[${i + 1}] ${s.name}: ❌ ${e.message.slice(0, 60)}`);
      continue;
    }
    stats.runs += 1;
    stats.admitted += r.admitted.length;
    stats.rejected += r.rejected.length;
    if (r.admitted.length === 0 && r.rejected.length === 0) stats.emptyRuns += 1;
    for (const x of r.rejected) {
      stats.failCodes[x.rejection.code] = (stats.failCodes[x.rejection.code] ?? 0) + 1;
    }
    stats.perRun.push({ name: s.name, admitted: r.admitted.length, rejected: r.rejected.length, error: r.error });
    console.log(
      `[${i + 1}] ${s.name}: 通过 ${r.admitted.length} / 拒 ${r.rejected.length}` +
        (r.error ? ` ⚠️ ${r.error.slice(0, 40)}` : '') +
        (r.admitted.length + r.rejected.length === 0 ? ' (空手而归)' : '')
    );
  }

  console.log('\n=== 汇总 ===');
  console.log('运行次数:', stats.runs, '| 崩溃:', stats.errors);
  console.log('产出候选:', stats.admitted, '| 平均每次', (stats.admitted / Math.max(1, stats.runs)).toFixed(2));
  console.log('被拒:', stats.rejected, '| 拒绝码分布:', JSON.stringify(stats.failCodes));
  console.log('空手而归:', stats.emptyRuns, '/', stats.runs);
})().catch((e) => console.error('失败:', e.stack || e.message));
