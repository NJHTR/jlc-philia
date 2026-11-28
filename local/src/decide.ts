/**
 * 决策：把装配好的上下文变成一次 turn 的动作集。
 *
 * 设计取舍（运行时 §2.3、§10）：
 *   · **提示词只写"你是谁、能做什么"，不写行为规则**。
 *     行为约束靠架构（动作闭集 + 校验），不靠提示词——提示词易碎，架构不会。
 *   · **模型只输出动作，不输出标签**。标签由 `deriveLabel` 从动作集派生。
 *   · **非法 JSON 不重试**：同样的 prompt 大概率得到同样的错。
 *     把错误信息留到下一轮上下文，让模型自己纠正。
 *   · **校验只做形状与权限**，不根据内容改判。
 */

import type { TurnAction, TurnDecision } from './turn.js';
import { validateShape } from './turn.js';
import type { AssembleResult } from './assemble.js';
import type { WakeRequest } from './wake.js';
import type { ChatMessage, ModelConfig, ModelResult, ToolCallRequest } from './model.js';
import { chatComplete } from './model.js';
import type { ModelToolSchema } from './tools.js';

export interface DecideOptions {
  modelConfig: ModelConfig;
  /** 这个 agent 的身份与能力边界（"你是谁"）。 */
  persona: {
    name: string;
    description: string;
    /** 它能做什么，用自然语言。不要写"你必须先做 X 再做 Y"这类流程约束。 */
    abilities: string[];
    /** 它的边界——不能做什么。这是"宪法"的一部分，可以写。 */
    boundaries: string[];
  };
  /** 上一轮的失败信息（比如非法 JSON 的错误），让模型自己纠正。 */
  previousError?: string;
}

export interface DecideResult {
  decision: TurnDecision;
  model: ModelResult;
  /** 模型的原始文本，便于排查"为什么它给出了这个动作"。 */
  raw: string;
}

/**
 * 调模型，拿回一个**已通过形状校验**的决策。
 *
 * 抛错的情形（由运行时记成 DECISION_FAILED，不重试）：
 *   · 模型没返回 JSON
 *   · JSON 结构不符合动作闭集
 *   · 校验不通过（比如 speak 有空段）
 */
export async function decide(
  context: AssembleResult,
  wake: WakeRequest,
  options: DecideOptions,
): Promise<DecideResult> {
  const messages = buildMessages(context, wake, options);
  const result = await chatComplete(messages, options.modelConfig);
  const parsed = parseDecision(result.content);

  const issues = validateShape(parsed);
  if (issues.length > 0) {
    throw new DecisionFormatError(
      `模型输出的动作不合规：${issues.map((i) => `${i.code}(${i.message})`).join('; ')}`,
      result.content,
    );
  }

  return { decision: parsed, model: result, raw: result.content };
}

export class DecisionFormatError extends Error {
  readonly raw: string;
  constructor(message: string, raw: string) {
    super(message);
    this.name = 'DecisionFormatError';
    this.raw = raw;
  }
}

/**
 * 把 JSON 文本抠出来。
 *
 * 模型经常包一层 ```json 围栏，或者在前后加解释文字。
 * **只做"取出第一个完整 JSON 对象"这一件事**，不做内容修正——
 * 修正会让"模型输出了什么"变得不可追溯。
 */
export function parseDecision(text: string): TurnDecision {
  const trimmed = text.trim();

  // 去掉 markdown 围栏
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/m.exec(trimmed);
  const candidate = fenced?.[1]?.trim() ?? trimmed;

  // 找到第一个 { 到最后一个 } —— 足够应付"前后有解释文字"的情况
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end === -1 || end < start) {
    throw new DecisionFormatError('模型输出里找不到 JSON 对象', text);
  }

  const jsonText = candidate.slice(start, end + 1);
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (e) {
    throw new DecisionFormatError(
      `JSON 解析失败：${e instanceof Error ? e.message : String(e)}`,
      text,
    );
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new DecisionFormatError('模型输出的 JSON 不是对象', text);
  }

  const obj = parsed as Record<string, unknown>;
  const actions = Array.isArray(obj.actions) ? (obj.actions as TurnAction[]) : null;
  if (actions === null) {
    throw new DecisionFormatError('JSON 里缺少 actions 数组（可以是空数组）', text);
  }

  const reason = typeof obj.reason === 'string' ? obj.reason : '';
  return { reason, actions };
}

// ── 提示词构建 ──────────────────────────────────────

/**
 * 组装给模型的 messages。
 *
 * **system 里只放"你是谁 + 能做什么 + 边界 + 输出形状"。**
 * 不放"先说 A 再说 B"这类流程规则——那是架构的事。
 */
export function buildMessages(
  context: AssembleResult,
  wake: WakeRequest,
  options: DecideOptions,
): ChatMessage[] {
  const { persona } = options;

  const system = [
    `你是「${persona.name}」。${persona.description}`,
    '',
    '你能做的事：',
    ...persona.abilities.map((a) => `- ${a}`),
    '',
    '边界：',
    ...persona.boundaries.map((b) => `- ${b}`),
    '',
    '你要输出一个 JSON 对象，形状固定：',
    '',
    '{',
    '  "reason": "一句话说明你为什么这么做",',
    '  "actions": [ ...动作... ]',
    '}',
    '',
    '可用的动作（只能用这些，不能发明）：',
    '- { "type": "speak", "segments": ["第一段", "第二段"] }  说话；多段表示连发几条',
    '- { "type": "speak", "segments": ["…"], "replyToSeq": 12 }  说话并指明在回第 12 条（可选）',
    '- { "type": "defer", "seq": 12 }                        稍后处理这条消息',
    '- { "type": "settle", "seq": 12 }                       这条消息已经处理完',
    '- { "type": "claim", "taskId": "task-1", "expectedRevision": 3 }  认领任务',
    '- { "type": "complete", "taskId": "task-1", "summary": "做完了" } 完成任务',
    '- { "type": "decline", "taskId": "task-1", "reason": "为什么我不接" } 明确不接',
    '- { "type": "delegate", "to": "a-2", "instruction": "让它做什么" } 委派',
    '',
    'actions 为空数组表示：这条消息我看到了，但不需要回应。这是正常选择。',
    '',
    '不要输出 JSON 以外的任何内容。',
    options.previousError
      ? `\n上一轮你输出的内容不合规：${options.previousError}\n这次请严格按上面的形状输出。`
      : '',
  ]
    .filter((line) => line !== '')
    .join('\n');

  const user = [
    `唤醒原因：${wake.reason}`,
    '',
    '以下是你这一轮能看到的内容：',
    '',
    ...context.kept.map((seg) => `## ${labelOf(seg.kind)}\n${seg.text}`),
    '',
    '请决定这一轮做什么。',
  ].join('\n');

  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

const KIND_LABEL: Record<string, string> = {
  pointer: '记忆索引',
  identity: '身份',
  summary: '会话摘要',
  /**
   * 〔为什么 presence 要有自己的标签〕
   * 第一版复用了 'recent'，结果渲染成「## 最近消息 … 🤔事实… ## 最近消息 …对话记录…」——
   * 两个同名段落相邻，模型会把前一个当成历史的一部分读过去，
   * 事实虽然在场但**结构上被淹没**，行为完全没变（实测 5/5 仍全员回）。
   * 标签是给模型的**分段信号**，不是装饰。
   */
  presence: '此刻的在场情况',
  /** 触发这一轮的那条消息。 */
  trigger: '触发这一轮的消息',
  recent: '最近消息',
  mentioned: '点名我的消息',
  pending: '待办',
  tools: '可用工具',
};

function labelOf(kind: string): string {
  return KIND_LABEL[kind] ?? kind;
}
