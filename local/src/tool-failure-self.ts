/**
 * 从工具失败模式产出 `self` 候选。
 *
 * ── 为什么需要这个来源 ──────────────────────────────
 *
 * 第 53 轮让 `self/` 有了第一个来源（反复搁置）。但那只覆盖"我不接活"这一类。
 * 更常见的自我失误是**工具层面的**：忘了传参数、路径写错、同一件事试三次。
 *
 * 而这些信号**模型抽取看不见** —— 它只读会话文本，看不到 `ExecuteResult.code`。
 * 所以必须由代码从 `toolSteps` 里读。
 *
 * ── 什么算"模式"而不是"一次偶然" ──────────────────
 *
 * 一次失败可能只是输入写错；**同一工具在同一轮里失败两次以上**才值得记。
 * 这个阈值是刻意的：单次失败的信息量太低，写成记忆会让索引噪声化。
 *
 * ── 为什么 claim 写行为而不是性格 ──────────────────
 *
 * 与第 53 轮同一个理由（协作 §17 #34 否决不可证伪的空话）：
 *   ✅ "在同一轮里对 `read_file` 连续失败 2 次，原因是 not_found"
 *   ❌ "我做事不细心"
 * 前一版可被证伪（下次同工具一次成功就推翻），也能指导行为（先确认路径）。
 */

import type { ToolLoopStep } from './tool-loop.js';

/** 一次工具失败。 */
export interface ToolFailure {
  /** 工具名。 */
  name: string;
  /** 失败码（not_found / forbidden / transient / invalid / output_invalid / unknown）。 */
  code: string;
  /** 参数摘要（去掉敏感内容，只留形状）。 */
  args: string;
  /** 第几步。 */
  step: number;
}

/**
 * 从一轮的步骤里收集失败。
 *
 * 〔为什么跳过 `transient`〕它是**环境问题**（超时、网络），不是我的失误。
 * 把它记成"我容易失败"会让自我认知变成对环境噪声的过拟合。
 */
export function collectToolFailures(steps: readonly ToolLoopStep[]): ToolFailure[] {
  const out: ToolFailure[] = [];
  for (const step of steps) {
    for (const { call, result } of step.results ?? []) {
      if (result.ok) continue;
      const code = result.code ?? 'unknown';
      // 环境性失败不算我的失误
      if (code === 'transient') continue;
      out.push({
        name: call.function.name,
        code,
        args: summarizeArgs(call.function.arguments),
        step: step.step,
      });
    }
  }
  return out;
}

/**
 * 参数摘要：只留 key，不留 value。
 *
 * 〔为什么不留 value〕参数里可能有路径、内容片段甚至密钥。
 * 自我认知需要的是"我在哪类调用上出错"，不是"我当时传了什么"。
 */
function summarizeArgs(raw: string): string {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed === null || typeof parsed !== 'object') return '';
    const keys = Object.keys(parsed as Record<string, unknown>);
    return keys.length === 0 ? '' : keys.join(', ');
  } catch {
    return '';
  }
}

/** 判定为"模式"的最小失败次数（同一工具）。 */
export const FAILURE_PATTERN_THRESHOLD = 2;

/** 一组同类失败。 */
export interface FailurePattern {
  name: string;
  code: string;
  failures: ToolFailure[];
}

/**
 * 按 `工具名 + 失败码` 分组，返回达到阈值的模式。
 *
 * 〔为什么把失败码也算进分组键〕`read_file` 两次 `not_found` 是"路径找错"，
 * 一次 `not_found` 加一次 `invalid` 是两件不同的事——混在一起会产出
 * 一条既不能指导行为也不能被证伪的模糊断言。
 */
export function findFailurePatterns(
  failures: readonly ToolFailure[],
  threshold: number = FAILURE_PATTERN_THRESHOLD,
): FailurePattern[] {
  const groups = new Map<string, FailurePattern>();
  for (const f of failures) {
    const key = `${f.name}::${f.code}`;
    const existing = groups.get(key);
    if (existing === undefined) {
      groups.set(key, { name: f.name, code: f.code, failures: [f] });
    } else {
      existing.failures.push(f);
    }
  }
  return [...groups.values()].filter((g) => g.failures.length >= threshold);
}

/** 失败码 → 人话的处置建议。 */
const CODE_ADVICE: Record<string, string> = {
  not_found: '先确认路径存在（用 list 看一眼）再读',
  forbidden: '先确认这个路径在允许范围内，不要反复试同一个',
  invalid: '先确认参数形状（必填项、类型）再重试',
  output_invalid: '这是工具实现的问题，重试没用——应该上报',
  unknown: '先看错误信息再决定下一步，不要盲目重试',
};

/**
 * 把失败模式转成一条 `self` 候选。
 *
 * 与 `repeatedDeferToCandidate` 同构：claim 写可观察行为、falsifiable 具体、
 * shield 五段填满。
 */
export function toolFailureToCandidate(pattern: FailurePattern): {
  category: 'self';
  claim: string;
  falsifiable: string;
  layer: 'SEMANTIC';
  scope: 'SELF';
  scopeRef: string;
  evidence: Array<{ kind: 'wake'; agentId: string; seq: number | null; decision: string }>;
  surprise: number;
  confidence: number;
  importance: number;
  selfShield: {
    symptom: string;
    cause: string;
    fix: string;
    verification: string;
    stopRule: string;
  };
} {
  const count = pattern.failures.length;
  const advice = CODE_ADVICE[pattern.code] ?? CODE_ADVICE['unknown'] ?? '先看错误再决定';
  const argShape = pattern.failures[0]?.args ?? '';

  const claim =
    `在同一轮里对 \`${pattern.name}\` 连续失败 ${count} 次（失败码 ${pattern.code}）` +
    (argShape === '' ? '' : `，出错的参数是 ${argShape}`);

  return {
    category: 'self',
    claim,
    falsifiable:
      `若之后再对 \`${pattern.name}\` 调用时一次就成功（没有出现 ${pattern.code}），` +
      '则这条不再成立',
    layer: 'SEMANTIC',
    scope: 'SELF',
    scopeRef: 'self',
    evidence: pattern.failures.map((f) => ({
      kind: 'wake' as const,
      agentId: 'self',
      seq: null,
      decision: `tool_failed:${f.name}:${f.code}`,
    })),
    // 反复失败比"搁置"更意外：它说明我在同一个地方撞了两次
    surprise: 0.7,
    confidence: 0.3,
    importance: 4,
    selfShield: {
      symptom: `\`${pattern.name}\` 在一轮内返回 ${pattern.code} ${count} 次`,
      cause:
        pattern.code === 'invalid'
          ? '参数形状不对（缺字段或类型错）'
          : pattern.code === 'not_found'
            ? '路径不存在或写错了'
            : '调用方式与该工具的实际要求不符',
      fix: advice,
      verification: `同一轮里对 \`${pattern.name}\` 的第一次调用就成功`,
      stopRule: `若第一次失败后按建议修正仍失败，就停下来把情况报告给人，不要试第三次`,
    },
  };
}
