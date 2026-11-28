/**
 * 记忆没有界面：它是文件；只有审计接口保留。
 *
 * ══════════════════════════════════════════════════
 * 这一轮的依据
 * ══════════════════════════════════════════════════
 *
 * 协作 §12.2 核对四个同类项目的结论：
 *
 *   > | 域 | 介质 | 触发升级的条件 |
 *   > | 记忆 | **文件**（`MEMORY.md` 索引 + 详情文件） | … |
 *
 *   > | 项目 | 记忆正文 |
 *   > | Claude Code | **文件**（`CLAUDE.md` / `MEMORY.md`，200 行索引） |
 *   > | Codex | SQLite `memories` |
 *   > | EasyCode | SQLite + 文件视图 |
 *   > | DSH | storage domain |
 *
 * **四个产品没有一个给记忆做了专门的界面。**
 *
 * §13.3 的关键一句：
 *
 *   > **〔为什么必须有这条上限〕** 因为它是**唯一自动进上下文**的东西。
 *   > 上限让它保持"**人能通读**"，这正是 Claude Code 能不用数据库的原因。
 *
 * 注意结构：记忆 → 自动进 agent 上下文 → 所以它必须短 → 短到人能通读。
 * **"人能通读"是"短"的副产品，不是"要给人一个界面"。**
 *
 * ══════════════════════════════════════════════════
 * 那"待审"怎么办？
 * ══════════════════════════════════════════════════
 *
 * 记忆 §1.6.5 路径①：
 *
 *   > | **① 人类确认** | 人看候选列表（单独的待审视图，不是对话上下文），点"对" |
 *
 * 文档确实要求一个"待审视图"。但**它不是记忆的入口**，而且——
 * 按 §8.3 刚教过我的那条原则（"插话就是发一条消息，不要建原语"）——
 * **"请人确认"也应该是 agent 说一句话，而不是系统给它开一个专用面板。**
 *
 * §9.7 晨会与日报就是那个形态：
 *
 *   > 合同助手发现验收单缺失"审计审定金额"字段，**这条等你拍板**
 *   > 你只需在第二条上回一个字。其余 200 条消息你没看过。
 *
 * 本轮**只做删除**；"让 agent 能请人确认"是下一步（尚未实现）。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// ══════════════════════════════════════════════════
// ① 前端不再有记忆界面
// ══════════════════════════════════════════════════

test('★ 记忆面板组件已删除', () => {
  assert.equal(existsSync('src/components/MemoryPanel.vue'), false);
});

test('★ 前端记忆 API 与类型已删除（不留死代码）', () => {
  assert.equal(existsSync('src/api/memory.ts'), false);
  assert.equal(existsSync('src/types/memory.ts'), false);
});

test('★ 会话视图里不再有任何记忆界面痕迹', async () => {
  // 〔为什么这条要查这么多词〕第一次做破坏验证时，我把
  // `<button class="memory-entry">记忆</button>` 加回视图——
  // **测试没挂**，因为当时只查了 MemoryPanel / memoryOpen 这些
  // 已经删掉的状态名，没查"按钮本身"。
  //
  // 一个只查"旧名字还在不在"的测试，挡不住"换一种写法重新加回来"。
  // 所以这里同时查：组件名、状态名、CSS 类名、以及赤裸的"记忆"二字。
  const src = await readFile('src/views/MessagesView.vue', 'utf8');
  for (const word of [
    'MemoryPanel',
    'memoryOpen',
    'memoryData',
    'memoryAgentId',
    'toggleMemory',
    'memory-entry', // ← 破坏验证暴露的缺口
    'getMemoryOverview',
  ]) {
    assert.ok(!src.includes(word), `MessagesView 不该再有「${word}」`);
  }
  // 赤裸的"记忆"二字：视图里不该出现任何以记忆为名的界面元素
  assert.ok(!src.includes('记忆'), 'MessagesView 里不该出现「记忆」字样');
});

test('★ 样式表里不再有记忆入口样式', async () => {
  const css = await readFile('src/styles/app.css', 'utf8');
  assert.ok(!css.includes('memory-entry'), '不该再有 .memory-entry');
  assert.ok(!css.includes('memory-panel'), '不该再有 .memory-panel');
});

// ══════════════════════════════════════════════════
// ② ★ 审计接口保留（这是"能看"的正路）
// ══════════════════════════════════════════════════

test('★ GET /api/v1/agents/:id/memory 仍然存在（审计与 CLI 用）', async () => {
  const { ensureLayout } = await import('../src/paths.js');
  const { writeSelf } = await import('../src/identity.js');
  const { ensureAgentConfig } = await import('../src/agent-state.js');
  const { addMemory } = await import('../src/memory-ledger.js');
  const { serve } = await import('../src/serve.js');

  const root = await mkdtemp(join(tmpdir(), 'jlc-no-ui-audit-'));
  try {
    await ensureLayout(root);
    await writeSelf(root, { actorId: 'u-1', displayName: '老王' });
    await ensureAgentConfig(root, 'a-1');
    await addMemory(root, 'a-1', {
      key: 'semantic:rule:x',
      layer: 'SEMANTIC',
      scope: 'PROJECT',
      scopeRef: 'jl',
      canonicalText: '这是一条可审计的记忆',
      provenance: { from: 'u', via: 'USER_CONFIRMED', at: '2026-11-28T10:00:00Z', confidence: 0.9 },
      evidence: 'u-1 原话',
      importance: 3,
      status: 'ACTIVE',
      confidence: 0.9,
    });

    const handle = await serve({ root, port: 0 });
    try {
      const res = await fetch(`${handle.url}/api/v1/agents/a-1/memory`, {
        headers: { Authorization: `Bearer ${handle.token}` },
      });
      assert.equal(res.status, 200, '审计接口必须保留');
      const body = (await res.json()) as { counts: { total: number } };
      assert.equal(body.counts.total, 1);
    } finally {
      await handle.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ══════════════════════════════════════════════════
// ③ ★ 记忆的"界面"就是文件本身
// ══════════════════════════════════════════════════

test('★ 记忆在磁盘上是一个人能通读的文件（§13.3）', async () => {
  const { ensureAgentConfig, agentPaths } = await import('../src/agent-state.js');
  const { addMemory, confirmMemory } = await import('../src/memory-ledger.js');
  const { consolidate } = await import('../src/memory-consolidate.js');

  const root = await mkdtemp(join(tmpdir(), 'jlc-no-ui-file-'));
  try {
    await ensureAgentConfig(root, 'a-1');
    await consolidate({
      root,
      agentId: 'a-1',
      candidates: [
        {
          category: 'rule',
          claim: '验收单缺少审计审定金额字段时会被退回',
          falsifiable: '若出现缺该字段但未退回的验收单，则本条为假',
          layer: 'SEMANTIC',
          scope: 'PROJECT',
          scopeRef: 'jl',
          evidence: [{ kind: 'message', conversationId: 'c1', seq: 12, messageHash: 'h', excerpt: '少了金额' }],
          surprise: 0.5,
          confidence: 0.3,
          importance: 4,
        },
      ],
      episodeSeqs: [12],
      inputSetHash: 'w1',
      now: Date.parse('2026-11-28T10:00:00Z'),
    });

    const indexPath = join(agentPaths(root, 'a-1').memory, 'MEMORY.md');
    assert.equal(existsSync(indexPath), true, 'MEMORY.md 必须存在');
    const text = await readFile(indexPath, 'utf8');
    // §13.3：一行一条，带链接与摘要
    assert.match(text, /验收单/);
    assert.ok(text.split('\n').length <= 200, '索引必须在 200 行内');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('★ 详情文件也是人可读的 markdown（不是 JSON blob）', async () => {
  const { ensureAgentConfig, agentPaths } = await import('../src/agent-state.js');
  const { consolidate } = await import('../src/memory-consolidate.js');
  const { readdir } = await import('node:fs/promises');

  const root = await mkdtemp(join(tmpdir(), 'jlc-no-ui-detail-'));
  try {
    await ensureAgentConfig(root, 'a-1');
    await consolidate({
      root,
      agentId: 'a-1',
      candidates: [
        {
          category: 'rule',
          claim: '某个具体的项目事实',
          falsifiable: '若该事实被推翻则为假',
          layer: 'SEMANTIC',
          scope: 'PROJECT',
          scopeRef: 'jl',
          evidence: [{ kind: 'message', conversationId: 'c1', seq: 1, messageHash: 'h', excerpt: '原话' }],
          surprise: 0.5,
          confidence: 0.3,
          importance: 3,
        },
      ],
      episodeSeqs: [1],
      inputSetHash: 'w2',
      now: Date.parse('2026-11-28T10:00:00Z'),
    });

    const ruleDir = join(agentPaths(root, 'a-1').memory, 'rule');
    assert.equal(existsSync(ruleDir), true);
    const files = await readdir(ruleDir);
    assert.ok(files.length > 0);
    const body = await readFile(join(ruleDir, files[0]!), 'utf8');
    assert.match(body, /^# /, '应该是 markdown 标题开头');
    assert.match(body, /## 表述/, '应该有可读的小节');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
