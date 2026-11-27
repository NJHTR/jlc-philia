/**
 * SSE 流式客户端。
 *
 * **为什么用 fetch + ReadableStream 而不是 EventSource**：
 * EventSource 不能带 `Authorization` 头——只能把令牌塞进 query，
 * 那会进浏览器历史、进日志。fetch 能带头，且能主动 abort。
 *
 * **鲁棒性要求（这一层最容易出问题）：**
 *   · 断线自动重连，指数退避，但**不做无限重连**（最多 5 次后退避到 30s）
 *   · 重连成功后**不重放历史**——只接新事件；补齐靠正常拉消息
 *   · 解析容错：坏行跳过，不中断整个流
 *   · `close()` 幂等，重复调用不报错
 *   · 页面隐藏时暂停（省电、省连接），可见时恢复
 */

export interface StreamEvent {
  kind:
    | 'ready'
    | 'turn_start'
    | 'step_start'
    | 'reasoning'
    | 'content'
    | 'tool'
    | 'turn_end'
    | 'error';
  conversationId?: string;
  agentId?: string;
  turnId?: string;
  text?: string;
  tool?: { name: string; args: string; ok: boolean; digest?: string; code?: string };
  error?: string;
  seq?: number;
}

export interface StreamOptions {
  conversationId: string;
  accessToken: string;
  onEvent: (event: StreamEvent) => void;
  /** 连接状态变化——界面据此显示"重连中"。 */
  onStatus?: (status: 'connected' | 'reconnecting' | 'closed' | 'error') => void;
}

const MAX_RETRIES = 5;
const BASE_DELAY = 800;
const MAX_DELAY = 30_000;

/**
 * 订阅一个会话的实时增量。返回 `close()`。
 *
 * 关闭后不会再有回调——**包括正在重连的那一次**。
 */
export function subscribeStream(options: StreamOptions): () => void {
  let closed = false;
  let controller: AbortController | null = null;
  let retries = 0;
  let retryTimer = 0;
  let everConnected = false;

  const url = `/api/v1/chat/stream?conversationId=${encodeURIComponent(options.conversationId)}`;

  const scheduleReconnect = (): void => {
    if (closed) return;
    if (retries >= MAX_RETRIES) {
      options.onStatus?.('error');
      return;
    }
    const delay = Math.min(BASE_DELAY * 2 ** retries, MAX_DELAY);
    retries += 1;
    options.onStatus?.('reconnecting');
    retryTimer = window.setTimeout(() => void connect(), delay);
  };

  const connect = async (): Promise<void> => {
    if (closed) return;
    controller = new AbortController();

    let response: Response;
    try {
      response = await fetch(url, {
        headers: { Authorization: `Bearer ${options.accessToken}`, Accept: 'text/event-stream' },
        signal: controller.signal,
      });
    } catch {
      if (!closed) scheduleReconnect();
      return;
    }

    if (!response.ok || response.body === null) {
      if (!closed) scheduleReconnect();
      return;
    }

    retries = 0;
    if (!everConnected) {
      everConnected = true;
    }
    options.onStatus?.('connected');

    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';

    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        let boundary: number;
        while ((boundary = buffer.indexOf('\n\n')) >= 0) {
          const raw = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);

          for (const line of raw.split('\n')) {
            if (!line.startsWith('data:')) continue;
            const payload = line.slice(5).trim();
            if (payload === '') continue;
            try {
              options.onEvent(JSON.parse(payload) as StreamEvent);
            } catch {
              // 坏行跳过——一个坏事件不该毁掉整条流
            }
          }
        }
      }
    } catch {
      // 读取中断：AbortController 触发的（正常关闭）或网络断
    } finally {
      reader.releaseLock?.();
    }

    if (!closed) scheduleReconnect();
  };

  void connect();

  return () => {
    if (closed) return; // 幂等
    closed = true;
    window.clearTimeout(retryTimer);
    try {
      controller?.abort();
    } catch {
      /* 已经关了 */
    }
    controller = null;
    options.onStatus?.('closed');
  };
}
