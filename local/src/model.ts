/**
 * 模型客户端（OpenAI 兼容协议）。
 *
 * 设计取舍（tech-stack D10）：
 *   · **零运行时依赖**：用 Node 内置的 `fetch`，不引官方 SDK。
 *     代价是 SSE 解析、重试、超时都要自己写（约 200 行）。
 *   · **只实现我们需要的两个调用**：非流式 + 流式。不做 embeddings、不做 tools——
 *     工具调用由我们自己校验（`turn.ts` 的动作闭集），比交给模型更可控。
 *   · **key 绝不进仓库**：只从环境变量或 `~/.jlc/secrets.json` 读，
 *     后者在用户主目录、不受 git 管。
 *
 * 已知边界：只支持 OpenAI 兼容协议。要接 Anthropic 原生协议需另写一个 adapter，
 * 但它们都提供兼容端点，所以暂不需要。
 */

import { readTextFile } from './fsx.js';

export interface ModelConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  /** 是否开启 thinking（DeepSeek 特有）。默认开启——决策类任务想清楚更好。 */
  thinking: boolean;
  /** reasoning effort：'low' | 'medium' | 'high'。 */
  reasoningEffort: 'low' | 'medium' | 'high';
  /** 单次请求超时（毫秒）。 */
  timeoutMs: number;
  /** 失败重试次数。只重试可恢复的错误（429 / 5xx / 网络）。 */
  maxRetries: number;
}

/** 模型请求的工具调用（OpenAI 形状）。 */
export interface ToolCallRequest {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  /** assistant 消息可携带工具调用。 */
  tool_calls?: ToolCallRequest[];
  /** role='tool' 时必须给，对应哪个调用。 */
  tool_call_id?: string;
}

export interface ModelUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  reasoningTokens: number;
}

export interface ModelResult {
  content: string;
  /** 模型请求的工具调用；没有则为空数组。 */
  toolCalls: ToolCallRequest[];
  /** DeepSeek 的思考内容；未开启 thinking 时为 null。 */
  reasoning: string | null;
  usage: ModelUsage;
  model: string;
  latencyMs: number;
}

export class ModelError extends Error {
  readonly status: number | null;
  readonly retryable: boolean;
  constructor(message: string, status: number | null, retryable: boolean) {
    super(message);
    this.name = 'ModelError';
    this.status = status;
    this.retryable = retryable;
  }
}

export const DEFAULT_CONFIG: Omit<ModelConfig, 'apiKey'> = {
  baseUrl: 'https://api.deepseek.com',
  model: 'deepseek-flash',
  thinking: true,
  reasoningEffort: 'high',
  timeoutMs: 60_000,
  maxRetries: 2,
};

/**
 * 从环境变量或本地 secrets 文件读配置。
 *
 * 顺序：显式传入 > 环境变量 > `~/.jlc/secrets.json`。
 * **失败时给出可操作的错误**，而不是让 fetch 报一个看不懂的 401。
 */
export async function loadModelConfig(
  overrides: Partial<ModelConfig> = {},
): Promise<ModelConfig> {
  const fromEnv = process.env.DEEPSEEK_API_KEY?.trim();
  const fromFile = fromEnv ? null : await readSecretsKey();

  const apiKey = overrides.apiKey ?? fromEnv ?? fromFile;
  if (!apiKey) {
    throw new ModelError(
      '找不到 API key。设置环境变量 DEEPSEEK_API_KEY，或运行 `jlc config set-key <key>`。',
      null,
      false,
    );
  }

  return {
    ...DEFAULT_CONFIG,
    ...overrides,
    apiKey,
  };
}

const SECRETS_PATH = `${process.env.USERPROFILE ?? process.env.HOME ?? '.'}/.jlc/secrets.json`;

async function readSecretsKey(): Promise<string | null> {
  try {
    const text = await readTextFile(SECRETS_PATH);
    if (text === null) return null;
    const parsed = JSON.parse(text) as { deepseekApiKey?: string };
    return parsed.deepseekApiKey?.trim() ?? null;
  } catch {
    return null;
  }
}

export function secretsPath(): string {
  return SECRETS_PATH;
}

/**
 * 发一次非流式对话。
 *
 * 重试策略：只重试**可恢复**的错误——网络异常、429、5xx。
 * 400 / 401 / 403 直接抛：重试没有意义，只会让调用方等更久。
 */
export async function chatComplete(
  messages: ChatMessage[],
  config: ModelConfig,
  tools?: readonly unknown[],
): Promise<ModelResult> {
  let lastError: ModelError | null = null;

  for (let attempt = 0; attempt <= config.maxRetries; attempt += 1) {
    if (attempt > 0) {
      // 退避：300ms, 900ms, ...
      await sleep(300 * 3 ** (attempt - 1));
    }

    const startedAt = Date.now();
    let response: Response;
    try {
      response = await fetch(`${config.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${config.apiKey}`,
        },
        body: JSON.stringify(buildBody(messages, config, false, tools)),
        signal: AbortSignal.timeout(config.timeoutMs),
      });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      lastError = new ModelError(`网络失败：${message}`, null, true);
      continue;
    }

    if (!response.ok) {
      const detail = await safeText(response);
      const retryable = response.status === 429 || response.status >= 500;
      lastError = new ModelError(
        `HTTP ${response.status}：${detail.slice(0, 300)}`,
        response.status,
        retryable,
      );
      if (!retryable) throw lastError;
      continue;
    }

    const json = (await response.json()) as ChatCompletion;
    const choice = json.choices?.[0];
    if (!choice?.message) {
      lastError = new ModelError('响应里没有 choices[0].message', response.status, true);
      continue;
    }

    return {
      content: choice.message.content ?? '',
      toolCalls: choice.message.tool_calls ?? [],
      reasoning: choice.message.reasoning_content ?? null,
      usage: {
        promptTokens: json.usage?.prompt_tokens ?? 0,
        completionTokens: json.usage?.completion_tokens ?? 0,
        totalTokens: json.usage?.total_tokens ?? 0,
        reasoningTokens: json.usage?.completion_tokens_details?.reasoning_tokens ?? 0,
      },
      model: json.model ?? config.model,
      latencyMs: Date.now() - startedAt,
    };
  }

  throw lastError ?? new ModelError('未知失败', null, false);
}

function buildBody(
  messages: ChatMessage[],
  config: ModelConfig,
  stream: boolean,
  tools?: readonly unknown[],
): unknown {
  const body: Record<string, unknown> = {
    model: config.model,
    messages,
    stream,
  };
  if (tools !== undefined && tools.length > 0) {
    body.tools = tools;
    body.tool_choice = 'auto';
  }
  if (config.thinking) {
    body.thinking = { type: 'enabled' };
    body.reasoning_effort = config.reasoningEffort;
  }
  return body;
}

async function safeText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return '';
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ── 响应类型（只声明用到的字段） ────────────────────

interface ChatCompletion {
  model?: string;
  choices?: Array<{
    message?: {
      content?: string | null;
      reasoning_content?: string | null;
      tool_calls?: ToolCallRequest[];
    };
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    completion_tokens_details?: { reasoning_tokens?: number };
  };
}
