/**
 * 流式模型调用（SSE）。
 *
 * **为什么要有它**：非流式时用户盯着空屏等 2–4 秒，然后一次蹦出几百字。
 * 流式把等待变成"看着它想、看着它写"，感知延迟从"等模型"变成"等第一个 token"。
 *
 * **DeepSeek 的流式约定（官方 thinking 文档）：**
 *   · `delta.reasoning_content` —— 思维链增量
 *   · `delta.content`         —— 正文增量
 *   · 两者**分别**累加，不能混在一起
 *   · `delta.tool_calls`       按 index 累积，arguments 是**分片字符串**，要拼接
 *   · 最后一个 chunk 带 `usage`（非流式时在顶层）
 *
 * **刻意不做的事**：
 *   · 不做重试——流已经吐了一半再重试会让前端收到重复文本。失败就失败，
 *     由上层决定要不要整轮重来。
 *   · 不做断点续传——本地场景没必要。
 *
 * **鲁棒性要求**（这是本轮的重点）：
 *   · 网络中断 → 抛出，但**已收到的内容仍然返回**（部分结果比全丢好）
 *   · 非法 JSON 行 → 跳过，不中断整个流
 *   · 超时 → 抛 `StreamTimeoutError`，同上保留已收到的部分
 */

import type { ChatMessage, ModelConfig, ModelResult, ToolCallRequest } from './model.js';

/** 流式增量。**reasoning 与 content 分开**，界面要分别显示。 */
export interface ModelDelta {
  kind: 'reasoning' | 'content';
  text: string;
}

export interface StreamOptions {
  /** 每收到一段增量就回调一次。 */
  onDelta?: (delta: ModelDelta) => void;
  /** 外部取消（用户点了停止）。 */
  signal?: AbortSignal;
}

/** 流被中断时抛这个，但 `partial` 里保留已收到的内容。 */
export class StreamError extends Error {
  readonly partial: Partial<ModelResult>;
  constructor(message: string, partial: Partial<ModelResult>) {
    super(message);
    this.name = 'StreamError';
    this.partial = partial;
  }
}

interface StreamChunk {
  choices?: Array<{
    delta?: {
      content?: string | null;
      reasoning_content?: string | null;
      tool_calls?: Array<{
        index?: number;
        id?: string;
        type?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
    finish_reason?: string | null;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    completion_tokens_details?: { reasoning_tokens?: number };
    prompt_cache_hit_tokens?: number;
    prompt_cache_miss_tokens?: number;
  };
  model?: string;
}

/**
 * 流式调用。返回完整的 `ModelResult`（与非流式同形）。
 *
 * 中断时抛 `StreamError`，其 `partial` 含已收到的部分——
 * 调用方可以选择"就用这半截"或"整轮重来"。
 */
export async function chatCompleteStream(
  messages: ChatMessage[],
  config: ModelConfig,
  tools: readonly unknown[] | undefined,
  options: StreamOptions = {},
): Promise<ModelResult> {
  const startedAt = Date.now();

  const body: Record<string, unknown> = {
    model: config.model,
    messages,
    stream: true,
    // 流式下要显式要 usage，否则最后一个 chunk 不带它
    stream_options: { include_usage: true },
  };
  if (config.thinking) {
    body.thinking = { type: 'enabled' };
    body.reasoning_effort = config.reasoningEffort;
  }
  if (tools !== undefined && tools.length > 0) {
    body.tools = tools;
    body.tool_choice = 'auto';
  }

  // 已收到的内容——中断时用它构造 partial
  let content = '';
  let reasoning = '';
  const toolAcc = new Map<number, { id: string; name: string; args: string }>();
  let usage: ModelResult['usage'] = {
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    reasoningTokens: 0,
    cacheHitTokens: 0,
    cacheMissTokens: 0,
  };
  let model = config.model;

  const partialNow = (): Partial<ModelResult> => ({
    content,
    reasoning: reasoning === '' ? null : reasoning,
    toolCalls: finalizeToolCalls(toolAcc),
    usage,
    model,
    latencyMs: Date.now() - startedAt,
  });

  let response: Response;
  try {
    response = await fetch(`${config.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.apiKey}`,
        Accept: 'text/event-stream',
      },
      body: JSON.stringify(body),
      signal: combineSignals(config.timeoutMs, options.signal),
    });
  } catch (e) {
    throw new StreamError(
      `连接失败：${e instanceof Error ? e.message : String(e)}`,
      partialNow(),
    );
  }

  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new StreamError(
      `HTTP ${response.status}：${detail.slice(0, 300)}`,
      partialNow(),
    );
  }
  if (response.body === null) {
    throw new StreamError('响应没有 body', partialNow());
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });

      // SSE：按行切，双换行分隔事件。这里只处理 data: 行。
      let newlineIndex: number;
      while ((newlineIndex = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newlineIndex).replace(/\r$/, '');
        buffer = buffer.slice(newlineIndex + 1);

        if (!line.startsWith('data:')) continue; // 空行、event:、注释都跳过
        const payload = line.slice(5).trim();
        if (payload === '[DONE]') continue;

        let chunk: StreamChunk;
        try {
          chunk = JSON.parse(payload) as StreamChunk;
        } catch {
          // 非法行跳过——一个坏 chunk 不该毁掉整条流
          continue;
        }

        if (chunk.model !== undefined) model = chunk.model;
        // ★ 必须判 != null：DeepSeek 在某些 chunk 里把 usage 显式置成 null，
        // 用 !== undefined 会漏过去，然后读 .prompt_tokens 直接崩。
        if (chunk.usage !== undefined && chunk.usage !== null) {
          usage = {
            promptTokens: chunk.usage.prompt_tokens ?? 0,
            completionTokens: chunk.usage.completion_tokens ?? 0,
            totalTokens: chunk.usage.total_tokens ?? 0,
            reasoningTokens: chunk.usage.completion_tokens_details?.reasoning_tokens ?? 0,
            cacheHitTokens: chunk.usage.prompt_cache_hit_tokens ?? 0,
            cacheMissTokens: chunk.usage.prompt_cache_miss_tokens ?? 0,
          };
        }

        const delta = chunk.choices?.[0]?.delta;
        if (delta === undefined) continue;

        // 思维链与正文严格分开累加
        if (typeof delta.reasoning_content === 'string' && delta.reasoning_content !== '') {
          reasoning += delta.reasoning_content;
          options.onDelta?.({ kind: 'reasoning', text: delta.reasoning_content });
        }
        if (typeof delta.content === 'string' && delta.content !== '') {
          content += delta.content;
          options.onDelta?.({ kind: 'content', text: delta.content });
        }

        // 工具调用：按 index 累积，arguments 是分片
        if (delta.tool_calls !== undefined) {
          for (const tc of delta.tool_calls) {
            const index = tc.index ?? 0;
            const acc = toolAcc.get(index) ?? { id: '', name: '', args: '' };
            if (tc.id !== undefined && tc.id !== '') acc.id = tc.id;
            if (tc.function?.name !== undefined && tc.function.name !== '') acc.name = tc.function.name;
            if (tc.function?.arguments !== undefined) acc.args += tc.function.arguments;
            toolAcc.set(index, acc);
          }
        }
      }
    }
  } catch (e) {
    // 中断（超时 / 用户取消 / 网络断）——把已收到的留下来
    const reason =
      e instanceof Error && (e.name === 'AbortError' || e.name === 'TimeoutError')
        ? '流被中断（取消或超时）'
        : `流出错：${e instanceof Error ? e.message : String(e)}`;
    throw new StreamError(reason, partialNow());
  } finally {
    reader.releaseLock?.();
  }

  return {
    content,
    toolCalls: finalizeToolCalls(toolAcc),
    reasoning: reasoning === '' ? null : reasoning,
    usage,
    model,
    latencyMs: Date.now() - startedAt,
  };
}

/** 把按 index 累积的分片整理成有序的工具调用列表。 */
function finalizeToolCalls(
  acc: Map<number, { id: string; name: string; args: string }>,
): ToolCallRequest[] {
  return [...acc.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([index, v]) => ({
      id: v.id === '' ? `call_${index}` : v.id,
      type: 'function' as const,
      function: { name: v.name, arguments: v.args === '' ? '{}' : v.args },
    }))
    .filter((c) => c.function.name !== '');
}

/** 合并"配置超时"与"外部取消"两个信号。 */
function combineSignals(timeoutMs: number, external: AbortSignal | undefined): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (external === undefined) return timeout;
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any([timeout, external]);
  }
  // 老 Node 没有 AbortSignal.any：手工桥接
  const controller = new AbortController();
  const abort = (reason: unknown) => controller.abort(reason);
  timeout.addEventListener('abort', () => abort(timeout.reason), { once: true });
  external.addEventListener('abort', () => abort(external.reason), { once: true });
  return controller.signal;
}
