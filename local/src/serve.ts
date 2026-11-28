/**
 * 本地守护进程：把本地运行时暴露成 HTTP。
 *
 * 为什么需要它：
 * - 浏览器/渲染进程读不了本地文件（沙箱），必须经由一个进程
 * - 保持与旧后端**相同的路径与字段名**（`/api/v1/chat/*`），
 *   这样界面几乎不用改就能跑在本地运行时上——先验证架构，再谈 Electron
 *
 * 安全（本地 HTTP 服务是真实攻击面，不能省）：
 * - 只绑 127.0.0.1，不绑 0.0.0.0
 * - 必须带 `Authorization: Bearer <token>`；token 每次启动随机生成
 * - 校验 `Origin` 只允许回环地址（防 DNS rebinding：外部网页解析到 127.0.0.1）
 * - 不提供任何静态文件服务，避免把守护进程变成 Web 服务器
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { layout } from './paths.js';
import { appendMessage, lastSeq, readMessages } from './message.js';
import {
  lookupAttachment,
  readAttachment,
  guessMime,
  attachmentHeaders,
} from './attachment-serve.js';
import {
  hasHuman,
  loadCursor,
  loadMeta,
  markRead,
  type ConversationMeta,
  type Participant,
} from './conversation.js';
import { requireSelf, type SelfIdentity } from './identity.js';
import type { AgentWorker } from './worker.js';
import { AuthError, type AuthService } from './auth.js';
import { toActivityView, toWakeViews } from './agent-activity.js';
import {
  loadLedger,
  memoryOverview,
  computeConsolidationLevel,
  confirmMemory,
  rejectMemory,
  MemoryError,
} from './memory-ledger.js';
import type { Broadcaster } from './broadcast.js';
import { PeerBus, InFlight } from './peer-bus.js';
import { readWakeTraces, activeDaysOf } from './agent-state.js';
import { aggregateBoard, boardPathOf, stalledTasks } from './agent-taskboard.js';
import { createTask, defaultAcceptance } from './taskboard.js';
import { listWorkspaces } from './workspace.js';

export interface ServeOptions {
  root: string;
  host?: string;
  port?: number;
  /** 显式指定 token（默认随机生成）。测试用。 */
  token?: string;
  /** 允许的 Origin 前缀；默认仅回环。 */
  allowedOrigins?: string[];
  /**
   * 常驻 agent。每个 worker 挂在收件箱上；消息落盘后由 serve 通知它。
   * 为空表示"纯消息服务"（当前默认）——不启动任何 agent。
   */
  workers?: AgentWorker[];
  /**
   * 用户认证服务。给了就挂载 `/api/v1/auth/*`（完整用户模块）；
   * 不给则只有启动令牌（纯本机工具形态）。
   */
  auth?: AuthService;
  /**
   * 实时广播器。给了就挂载 `GET /api/v1/chat/stream`（SSE）。
   * 前端用它接收推理/正文的增量，而不是等完整消息。
   */
  broadcaster?: Broadcaster;
  /**
   * agent 之间的消息总线。
   *
   * 〔为什么由调用方传入而不是内部新建〕因为 worker 需要拿到**同一个实例**
   * 才能被它通知。serve 内部新建一个，worker 手里那个就永远是空的。
   */
  peerBus?: PeerBus;
  /** "谁正在处理"登记表；不给则内部新建。 */
  inFlight?: InFlight;
}

export interface ServeHandle {
  url: string;
  port: number;
  token: string;
  close(): Promise<void>;
}

const ALLOWED_ORIGIN_DEFAULT = [
  'http://127.0.0.1',
  'http://localhost',
  'http://[::1]',
];

export async function serve(options: ServeOptions): Promise<ServeHandle> {
  const root = options.root;
  const host = options.host ?? '127.0.0.1';
  const token = options.token ?? randomBytes(24).toString('base64url');
  const allowedOrigins = options.allowedOrigins ?? ALLOWED_ORIGIN_DEFAULT;

  /**
   * 本机默认身份。
   *
   * **有用户系统时它是可选的**：登录用户以自己身份说话，不需要本机身份。
   * 没有用户系统（纯 CLI/agent 形态）时才必须——因为没有身份的消息署名不可预期。
   */
  const hasAuth = options.auth !== undefined;
  let self: SelfIdentity;
  if (hasAuth) {
    self = await requireSelf(root).catch(() => ({
      actorId: 'local',
      displayName: '本地用户',
    }));
  } else {
    self = await requireSelf(root);
  }

  /**
   * 每个请求的实际身份。
   *
   * **为什么不能只在启动时定一次**：登录后每个用户应该以自己的身份说话。
   * 启动时的 `self` 只是"本机默认身份"，用于 CLI/agent 那条不登录的路径。
   *
   * 优先级：
   *   ① 认证令牌有效 → 用它的 actorId（多用户聊天）
   *   ② 否则 → 启动身份（本机工具路径的兜底）
   *
   * 〔为什么不要求必须登录〕因为 `jlc serve` 的原始用途是本机 agent 服务，
   * 它自己带启动令牌。要求登录会让 CLI 路径也依赖用户系统。
   */
  const resolveSelf = async (req: IncomingMessage): Promise<SelfIdentity> => {
    const authService = options.auth ?? null;
    if (authService === null) return self;
    const presented = bearerOf(req);
    if (presented === null) return self;
    const user = await authService.findByAccessToken(presented);
    if (user === null) return self;
    return { actorId: user.actorId, displayName: user.displayName };
  };

  // 常驻 agent：启动时开始等收件箱
  const workers = options.workers ?? [];
  const workerLoops = workers.map((w) => w.start());

  /**
   * 消息落盘后，把事件交给所有 worker 路由。
   * 每个 worker 自己判断"这条该不该唤醒我"——serve 不做判断，
   * 否则就变成中央调度器（运行时 §1 第 1 条）。
   */
  const notifyWorkers = async (
    conversationId: string,
    meta: ConversationMeta,
    record: { seq: number; actorId: string; text: string },
    depth = 0,
  ): Promise<void> => {
    if (workers.length === 0) return;
    // 路由需要"哪些成员是 Agent"——从会话 meta 推
    const agentIds = meta.participants
      .filter((p) => p.kind === 'agent')
      .map((p) => p.actorId);
    const conversation = {
      conversationId,
      memberIds: meta.participants.map((p) => p.actorId),
      agentIds,
      isDirect: meta.participants.length === 2,
    };
    // ★ 必须解析 @提及，否则群聊里谁都不会醒。
    //
    // 判定规则（运行时 §3.1）：群聊的消息只有在
    //   ① 点名了某个 agent，或 ② 它是这个任务的所有者
    // 时才唤醒它。而点名信息只能从文本里认——它没被存在消息里。
    const mentions = extractMentions(record.text, agentIds);

    for (const worker of workers) {
      await worker.onMessage({
        conversation,
        seq: record.seq,
        actorId: record.actorId,
        text: record.text,
        mentions,
        depth,
      });
    }
  };

  /**
   * agent 之间的消息总线（阶段 D）。
   *
   * 〔为什么在这里造而不是让 worker 自己持有〕路由需要知道会话的成员构成，
   * 而成员快照在 serve 手里（`notifyWorkers` 已经在用它）。让 worker 自己
   * 去读 meta 会造成两份成员判断，迟早不一致。
   */
  // 〔优先用调用方传入的那个〕因为 worker 手里已经有它的引用
  // （worker.attachPeerBus 早就调过了）。如果这里再 new 一个，
  // worker 通知的将是另一个实例，路由永远收不到消息——
  // 那是一个非常安静的死锁：功能看起来存在，实际什么都没发生。
  const peerBus = options.peerBus ?? new PeerBus();
  // 同一个 inFlight 给所有 worker，才能互相看到"谁在处理"
  const inFlight = options.inFlight ?? new InFlight();
  for (const worker of workers) {
    peerBus.register(
      worker.agentId,
      () => worker.conversations(),
      async (message, conversation) => {
        // 收到别的 agent 的发言：按普通 MESSAGE 唤醒它自己
        await worker.onMessage({
          conversation,
          seq: message.seq,
          actorId: message.actorId,
          text: message.text,
          mentions: [],
          depth: message.depth,
        });
      },
    );
    worker.attachPeerBus(peerBus);
    worker.attachInFlight(inFlight);
  }

  const server = createServer((req, res) => {
    handle(
      req,
      res,
      root,
      token,
      allowedOrigins,
      notifyWorkers,
      options.auth ?? null,
      resolveSelf,
      workers,
      options.broadcaster ?? null,
      options.peerBus ?? null,
    ).catch(
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        writeJson(res, 500, { code: 'INTERNAL', message });
      },
    );
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, host, () => resolve());
  });

  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;

  return {
    url: `http://${host}:${port}`,
    port,
    token,
    close: async () => {
      // 先停 agent：它们挂在收件箱上，必须唤醒才能退出
      await Promise.all(workers.map((w) => w.stop()));
      await Promise.all(workerLoops);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

type NotifyWorkers = (
  conversationId: string,
  meta: ConversationMeta,
  record: { seq: number; actorId: string; text: string },
) => Promise<void>;

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  root: string,
  token: string,
  allowedOrigins: readonly string[],
  notifyWorkers: NotifyWorkers,
  auth: AuthService | null,
  resolveSelf: (req: IncomingMessage) => Promise<SelfIdentity>,
  workers: readonly AgentWorker[],
  broadcaster: Broadcaster | null,
  peerBus: PeerBus | null,
): Promise<void> {
  // --- Origin 校验（防 DNS rebinding）---
  const origin = req.headers.origin;
  if (typeof origin === 'string' && origin !== '') {
    if (!allowedOrigins.some((allowed) => origin === allowed || origin.startsWith(`${allowed}:`))) {
      writeJson(res, 403, { code: 'ORIGIN_FORBIDDEN', message: 'Origin 不被允许' });
      return;
    }
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  }

  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    res.end();
    return;
  }

  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
  const path = url.pathname;
  const method = req.method ?? 'GET';

  // ── 认证端点：必须在令牌校验**之前**处理 ──
  // 因为登录时用户还没有令牌。这些端点自己决定要不要鉴权。
  if (auth !== null) {
    const handled = await handleAuth(req, res, auth, method, path);
    if (handled) return;
  }

  // --- 令牌校验 ---
  //
  // **两套令牌都要认**：
  //   · 启动令牌 token —— CLI / agent 工具路径（不登录）
  //   · 登录会话令牌   —— 浏览器用户路径
  //
  // 只认其中一套都会让另一条路径失效：只认启动令牌则前端登录后所有请求 401；
  // 只认会话令牌则 CLI 用不了。
  const authorization = req.headers.authorization ?? '';
  const presented = authorization.startsWith('Bearer ') ? authorization.slice(7).trim() : '';
  const sessionUser =
    auth !== null && presented !== '' ? await auth.findByAccessToken(presented) : null;
  if (presented !== token && sessionUser === null) {
    writeJson(res, 401, { code: 'UNAUTHORIZED', message: '缺少或错误的令牌' });
    return;
  }

  // 到这里身份可以定了：认证端点已处理完，令牌也已校验
  const self = await resolveSelf(req);

  // GET /api/v1/chat/conversations
  if (method === 'GET' && path === '/api/v1/chat/conversations') {
    writeJson(res, 200, await listConversations(root, self));
    return;
  }

  // GET /api/v1/chat/stream?conversationId=c1 —— SSE 实时增量
  if (method === 'GET' && path === '/api/v1/chat/stream') {
    const conversationId = url.searchParams.get('conversationId') ?? '';
    if (broadcaster === null) {
      writeJson(res, 503, { code: 'STREAM_UNAVAILABLE', message: '没有启用流式' });
      return;
    }
    if (conversationId === '') {
      writeJson(res, 400, { code: 'INVALID', message: '需要 conversationId' });
      return;
    }

    res.statusCode = 200;
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    // 某些反向代理会缓冲 SSE，这个头让它直通
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    // 心跳：让中间的代理/浏览器知道连接是活的
    const heartbeat = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        /* 连接已断，下面的 close 会清理 */
      }
    }, 15_000);
    heartbeat.unref?.();

    const unsubscribe = broadcaster.subscribe(conversationId, (event) => {
      try {
        res.write(`data: ${JSON.stringify(event)}\n\n`);
      } catch {
        // 写失败说明连接断了——取消订阅，别让这个死连接一直占着
        unsubscribe();
      }
    });

    const cleanup = () => {
      clearInterval(heartbeat);
      unsubscribe();
    };
    req.on('close', cleanup);
    req.on('error', cleanup);

    // 先发一条 ready，前端据此确认连接建立（避免"看起来连上了其实没连"）
    res.write(`data: ${JSON.stringify({ kind: 'ready', conversationId, seq: 0 })}\n\n`);
    return;
  }

  // GET /api/v1/tasks —— 任务板聚合视图（四种参与方式的状态）
  if (method === 'GET' && path === '/api/v1/tasks') {
    const board = boardPathOf(root);
    try {
      const tasks = await aggregateBoard(board);
      writeJson(res, 200, { tasks, stalled: stalledTasks(tasks).map((t) => t.taskId) });
    } catch {
      // 还没有板：返回空，不是错误
      writeJson(res, 200, { tasks: [], stalled: [] });
    }
    return;
  }

  // POST /api/v1/tasks —— 建任务
  if (method === 'POST' && path === '/api/v1/tasks') {
    const body = await readJsonBody(req);
    const subject = typeof body['subject'] === 'string' ? body['subject'].trim() : '';
    if (subject === '') {
      writeJson(res, 400, { code: 'INVALID_TASK', message: 'subject 不能为空' });
      return;
    }
    const modeRaw = body['mode'];
    const mode = modeRaw === 'coop' || modeRaw === 'compete' ? modeRaw : 'solo';
    const capacityRaw = body['capacity'];
    const capacity =
      typeof capacityRaw === 'number' && Number.isInteger(capacityRaw) && capacityRaw > 0
        ? capacityRaw
        : mode === 'solo'
          ? 1
          : 2;
    const candidatesRaw = body['candidates'];
    const candidates = Array.isArray(candidatesRaw)
      ? candidatesRaw.filter((x): x is string => typeof x === 'string')
      : [];

    const task = await createTask(boardPathOf(root), {
      id: typeof body['id'] === 'string' ? body['id'] : `task-${Date.now()}`,
      subject,
      description: typeof body['description'] === 'string' ? body['description'] : '',
      mode,
      capacity,
      candidates,
      acceptance:
        typeof body['criteria'] === 'string' && body['criteria'].trim() !== ''
          ? { kind: 'auto', criteria: body['criteria'], judgeId: null }
          : defaultAcceptance(),
    });
    writeJson(res, 201, task);
    return;
  }

  // GET /api/v1/agents/activity —— 每个常驻 agent 的当前活动（L1+L2）
  if (method === 'GET' && path === '/api/v1/agents/activity') {
    const views = workers.map((w) =>
      toActivityView(w.agentId, w.recentToolSteps(), w.snapshot()),
    );
    writeJson(res, 200, { agents: views });
    return;
  }

  // GET /api/v1/agents/:id/memory —— 这个 agent 学到了什么（三分法分组）
  //
  // 〔为什么要这个端点〕在此之前记忆只存在于文件里，人看不到 agent 学到什么，
  // 也就无法判断这些记忆对不对。**看不到的记忆是不可信的。**
  const memoryMatch = /^\/api\/v1\/agents\/([^/]+)\/memory$/.exec(path);
  if (method === 'GET' && memoryMatch) {
    const agentId = decodeURIComponent(memoryMatch[1]!);
    try {
      const ledger = await loadLedger(root, agentId);
      // 资历：activeDays 从唤醒记录里最早的一条推算（记忆 §1.5 要"自然日数"）。
      // 〔为什么之前是 0〕没有来源，于是"老员工"永远到不了。
      const activeDays = await activeDaysOf(root, agentId).catch(() => 0);
      const level = computeConsolidationLevel(ledger, { activeDays });
      const overview = memoryOverview(agentId, ledger, {
        level: level.level,
        band: level.band,
      });
      writeJson(res, 200, overview);
    } catch (e) {
      writeJson(res, 500, {
        code: 'MEMORY_READ_FAILED',
        message: e instanceof Error ? e.message : String(e),
      });
    }
    return;
  }

  // POST /api/v1/agents/:id/memory/:key/confirm —— 人确认一条候选
  //
  // 〔为什么这个端点必须存在〕硬规则①：CANDIDATE 永不进提示。
  // 而文档给的晋升路径①就是"人类确认"。没有这个端点，
  // 候选永远升不了级 —— 记忆能看，但**永远是猜测**。
  const confirmMatch = /^\/api\/v1\/agents\/([^/]+)\/memory\/([^/]+)\/confirm$/.exec(path);
  if (method === 'POST' && confirmMatch) {
    const agentId = decodeURIComponent(confirmMatch[1]!);
    const key = decodeURIComponent(confirmMatch[2]!);
    const body = await readJsonBody(req).catch(() => ({}) as Record<string, unknown>);
    const verdict = body['verdict'] === 'reject' ? 'reject' : 'accept';
    try {
      if (verdict === 'accept') {
        const entry = await confirmMemory(root, agentId, key, {
          by: 'human',
          // 人可以给一个置信度，但仍走 confirmMemory 的校验
          ...(typeof body['confidence'] === 'number' ? { confidence: body['confidence'] } : {}),
        });
        writeJson(res, 200, {
          ok: true,
          key: entry.key,
          status: entry.status,
          confidence: entry.confidence,
        });
      } else {
        const reason = typeof body['reason'] === 'string' ? body['reason'] : '';
        const entry = await rejectMemory(root, agentId, key, {
          reason,
          ...(typeof body['now'] === 'number' ? { now: body['now'] } : {}),
        });
        writeJson(res, 200, { ok: true, key: entry.key, status: entry.status });
      }
    } catch (e) {
      const code = e instanceof MemoryError ? e.code : 'MEMORY_WRITE_FAILED';
      // 〔为什么 409 而不是 400〕"找不到"和"状态不对"是**冲突**，
      // 不是参数错——参数是对的，只是当前状态不允许这么做。
      const status = e instanceof MemoryError && e.code === 'INVALID_ENTRY' ? 404 : 409;
      writeJson(res, status, {
        code,
        message: e instanceof Error ? e.message : String(e),
      });
    }
    return;
  }

  // GET /api/v1/agents/:id/wakes —— 唤醒痕迹（含沉默原因）
  const wakesMatch = /^\/api\/v1\/agents\/([^/]+)\/wakes$/.exec(path);
  if (method === 'GET' && wakesMatch) {
    const agentId = decodeURIComponent(wakesMatch[1]!);
    const traces = await readWakeTraces(root, agentId, 20);
    writeJson(res, 200, { agentId, wakes: toWakeViews(traces) });
    return;
  }

  // GET /api/v1/chat/contacts
  if (method === 'GET' && path === '/api/v1/chat/contacts') {
    writeJson(res, 200, await listContacts(root, self));
    return;
  }

  const detailMatch = /^\/api\/v1\/chat\/conversations\/([^/]+)$/.exec(path);
  if (method === 'GET' && detailMatch) {
    writeJson(res, 200, await conversationDetail(root, self, decodeURIComponent(detailMatch[1]!)));
    return;
  }

  const readStatesMatch = /^\/api\/v1\/chat\/conversations\/([^/]+)\/read-states$/.exec(path);
  if (method === 'GET' && readStatesMatch) {
    const meta = await requireMeta(root, decodeURIComponent(readStatesMatch[1]!));
    writeJson(res, 200, await memberViews(root, meta, self));
    return;
  }

  const messagesMatch = /^\/api\/v1\/chat\/conversations\/([^/]+)\/messages$/.exec(path);
  if (method === 'POST' && messagesMatch) {
    const conversationId = decodeURIComponent(messagesMatch[1]!);
    await requireMeta(root, conversationId);
    const body = await readJsonBody(req);
    const content = typeof body['content'] === 'string' ? body['content'].trim() : '';
    if (!content) {
      writeJson(res, 400, { code: 'INVALID_MESSAGE', message: '内容不能为空' });
      return;
    }
    const meta = await requireMeta(root, conversationId);
    const record = await appendMessage(
      root,
      conversationId,
      { actorId: self.actorId, kind: 'text', text: content },
      { durable: true },
    );
    // 落盘之后再通知：worker 醒来读文件时这条一定可见
    await notifyWorkers(conversationId, meta, {
      seq: record.seq,
      actorId: self.actorId,
      text: record.text ?? '',
    });
    writeJson(res, 201, {
      id: String(record.seq),
      senderId: self.actorId,
      senderName: self.displayName,
      content: record.text ?? '',
      createdAt: record.ts,
      own: true,
      system: false,
      kind: record.kind,
      burstId: record.burstId ?? null,
      replyToSeq: record.replyToSeq ?? null,
    });
    return;
  }

  const readMatch = /^\/api\/v1\/chat\/conversations\/([^/]+)\/read$/.exec(path);
  if (method === 'POST' && readMatch) {
    const conversationId = decodeURIComponent(readMatch[1]!);
    await requireMeta(root, conversationId);
    const latest = await lastSeq(root, conversationId);
    if (latest > 0) await markRead(root, conversationId, self.actorId, latest);
    res.statusCode = 204;
    res.end();
    return;
  }

  if (method === 'GET' && path === '/api/v1/health') {
    writeJson(res, 200, { ok: true, actorId: self.actorId });
    return;
  }

  /*
   * GET /api/v1/attachments/:sha256?conversationId=c1 —— 读会话内的附件（R5）
   *
   * 〔为什么必须带 conversationId 并且校验〕
   * 附件目录是**按会话隔离**的（`mirror/<conv>/attachment/`）。
   * 只凭哈希就返回内容，等于让任何人用一个哈希读遍所有会话的附件。
   * 所以：先按会话定位目录，再在**该目录内**按哈希前缀查找。
   *
   * 〔为什么客户端不能给路径〕
   * 给了路径就等于把"读哪个文件"的决定权交给了客户端。
   * 这里只接受 `sha256`（64 位十六进制），**路径由服务端自己拼**。
   */
  if (method === 'GET' && path.startsWith('/api/v1/attachments/')) {
    const sha = path.slice('/api/v1/attachments/'.length);
    const conversationId = url.searchParams.get('conversationId') ?? '';
    if (conversationId === '') {
      writeJson(res, 400, { code: 'INVALID_REQUEST', message: '缺少 conversationId' });
      return;
    }
    const found = await lookupAttachment(root, conversationId, sha);
    if (!found.ok) {
      // 〔为什么 not-found 与 bad-hash 都给 404〕
      // 区分它们会泄露"这个哈希在这个会话里存在吗"这一位信息。
      writeJson(res, 404, { code: 'NOT_FOUND', message: '附件不存在或不属于该会话' });
      return;
    }
    const data = await readAttachment(found.absPath);
    const mime = guessMime(found.name);
    const headers = attachmentHeaders(mime, found.name, data.length);
    res.statusCode = 200;
    for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
    res.end(data);
    return;
  }

  writeJson(res, 404, { code: 'NOT_FOUND', message: `未知路径：${method} ${path}` });
}

// ---------------------------------------------------------------- 读模型

interface ConversationSummaryDto {
  id: string;
  name: string;
  avatarText: string;
  preview: string;
  latestSenderName: string | null;
  updatedAt: string;
  unreadCount: number;
  group: boolean;
}

async function listConversations(root: string, self: SelfIdentity): Promise<ConversationSummaryDto[]> {
  const mirrorDir = layout(root).mirrorDir;
  let entries: string[];
  try {
    const dirs = await readdir(mirrorDir, { withFileTypes: true });
    entries = dirs.filter((d) => d.isDirectory()).map((d) => d.name);
  } catch (error) {
    if (typeof error === 'object' && error !== null && (error as { code?: string }).code === 'ENOENT') {
      return [];
    }
    throw error;
  }

  const summaries: ConversationSummaryDto[] = [];
  for (const conversationId of entries) {
    const meta = await loadMeta(root, conversationId);
    if (!meta) continue;
    // 只列出我参与的会话——成员关系就是本地可见性边界
    if (!meta.participants.some((p) => p.actorId === self.actorId)) continue;

    const { messages } = await readMessages(root, conversationId);
    const last = messages[messages.length - 1];
    const cursor = await loadCursor(root, conversationId, self.actorId);
    const latest = last?.seq ?? 0;

    summaries.push({
      id: conversationId,
      name: displayName(meta, self.actorId),
      avatarText: initial(displayName(meta, self.actorId)),
      preview: last ? `${last.actorId === self.actorId ? '我' : last.actorId}：${last.text ?? '[附件]'}` : '暂无消息',
      latestSenderName: last?.actorId ?? null,
      updatedAt: last?.ts ?? meta.createdAt,
      unreadCount: Math.max(0, latest - cursor.lastReadSeq),
      group: meta.participants.length > 2 || (meta.participants.length === 2 && hasHuman(meta)),
    });
  }

  summaries.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
  return summaries;
}

async function conversationDetail(root: string, self: SelfIdentity, conversationId: string) {
  const meta = await requireMeta(root, conversationId);
  const { messages } = await readMessages(root, conversationId);
  return {
    id: conversationId,
    name: displayName(meta, self.actorId),
    group: meta.participants.length > 2,
    members: await memberViews(root, meta, self),
    messages: messages.map((m) => ({
      id: String(m.seq),
      senderId: m.actorId,
      senderName: m.actorId === self.actorId ? self.displayName : m.actorId,
      content: m.text ?? '',
      createdAt: m.ts,
      own: m.actorId === self.actorId,
      system: m.kind === 'system',
      kind: m.kind,
      burstId: m.burstId ?? null,
      replyToSeq: m.replyToSeq ?? null,
      refs: m.refs ?? [],
      // 这一轮的工具轨迹（如果有）。界面据此在 agent 消息下展开。
      trace: normalizeTrace(m.meta?.['trace']),
      // 这一轮的思维链。随消息落盘，刷新后也能看到"它是怎么想的"。
      reasoning: m.meta?.['reasoning'] ?? null,
    })),
  };
}

async function memberViews(root: string, meta: ConversationMeta, self: SelfIdentity) {
  const result: Array<Record<string, unknown>> = [];
  for (const p of meta.participants) {
    const cursor = await loadCursor(root, meta.id, p.actorId);
    result.push({
      id: p.actorId,
      name: p.actorId === self.actorId ? self.displayName : p.actorId,
      initial: initial(p.actorId),
      kind: p.kind,
      role: p.role,
      department: null,
      jobTitle: null,
      lastReadMessageId: cursor.lastReadSeq,
      lastReadSeq: cursor.lastReadSeq,
      pendingCount: cursor.pendingSet.length,
    });
  }
  return result;
}

async function listContacts(root: string, self: SelfIdentity) {
  // 本地没有"通讯录"概念：候选项来自我在的会话里出现过的参与者
  const seen = new Map<string, { id: string; displayName: string; kind: string }>();
  const mirrorDir = layout(root).mirrorDir;
  let entries: string[] = [];
  try {
    const dirs = await readdir(mirrorDir, { withFileTypes: true });
    entries = dirs.filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return [];
  }
  for (const conversationId of entries) {
    const meta = await loadMeta(root, conversationId);
    if (!meta) continue;
    if (!meta.participants.some((p) => p.actorId === self.actorId)) continue;
    for (const p of meta.participants) {
      if (p.actorId === self.actorId || seen.has(p.actorId)) continue;
      seen.set(p.actorId, { id: p.actorId, displayName: p.actorId, kind: p.kind });
    }
  }
  return [...seen.values()].map((c) => ({
    id: c.id,
    displayName: c.displayName,
    initial: initial(c.displayName),
    email: null,
    department: null,
    jobTitle: null,
    avatarColor: null,
    kind: c.kind,
  }));
}

async function requireMeta(root: string, conversationId: string): Promise<ConversationMeta> {
  const meta = await loadMeta(root, conversationId);
  if (!meta) throw new Error(`会话不存在：${conversationId}`);
  return meta;
}

function displayName(meta: ConversationMeta, selfId: string): string {
  if (meta.name) return meta.name;
  const others = meta.participants.filter((p: Participant) => p.actorId !== selfId);
  return others.map((p) => p.actorId).join('、') || '私聊';
}

function initial(value: string): string {
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, 1).toUpperCase() : '?';
}

// ---------------------------------------------------------------- HTTP 工具

const MAX_BODY = 1024 * 1024;

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > MAX_BODY) throw new Error('请求体过大');
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('请求体不是合法 JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('请求体必须是对象');
  }
  return parsed as Record<string, unknown>;
}

function writeJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(body);
}

/** 供测试：列出镜像里的会话目录（不含细节）。 */
export async function listMirrorConversations(root: string): Promise<string[]> {
  try {
    const dirs = await readdir(layout(root).mirrorDir, { withFileTypes: true });
    return dirs.filter((d) => d.isDirectory()).map((d) => d.name).sort();
  } catch {
    return [];
  }
}

/** 供测试：确认路径是非目录（避免误用）。 */
export async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/** 供测试与诊断：把工作区列表也暴露出来（界面暂不消费）。 */
export async function workspacesForPanel(root: string) {
  return listWorkspaces(root);
}

export { join };

// ── 认证端点（照 server/ 的 AuthController） ──────────

/**
 * 处理 `/api/v1/auth/*`。返回 true 表示已处理。
 *
 * 契约完全照 Java 后端：路径、请求体字段、响应形状、错误码都一致，
 * 所以 `src/api/auth.ts` 一行都不用改。
 */
async function handleAuth(
  req: IncomingMessage,
  res: ServerResponse,
  auth: AuthService,
  method: string,
  path: string,
): Promise<boolean> {
  const PREFIX = '/api/v1/auth';
  if (!path.startsWith(PREFIX)) return false;

  try {
    // POST /auth/registration-codes
    if (method === 'POST' && path === `${PREFIX}/registration-codes`) {
      const body = await readJsonBody(req);
      const forwarded = req.headers['x-forwarded-for'];
      const clientAddress =
        typeof forwarded === 'string'
          ? forwarded
          : (req.socket.remoteAddress ?? null);
      writeJson(res, 200, await auth.requestRegistrationCode(body['email'], clientAddress));
      return true;
    }

    // POST /auth/registration-codes/verify
    if (method === 'POST' && path === `${PREFIX}/registration-codes/verify`) {
      const body = await readJsonBody(req);
      writeJson(res, 200, await auth.verifyRegistrationCode(body['email'], body['code']));
      return true;
    }

    // POST /auth/registrations
    if (method === 'POST' && path === `${PREFIX}/registrations`) {
      const body = await readJsonBody(req);
      writeJson(
        res,
        200,
        await auth.register({
          verificationToken: body['verificationToken'],
          displayName: body['displayName'],
          password: body['password'],
          birthday: body['birthday'],
          gender: body['gender'],
        }),
      );
      return true;
    }

    // POST /auth/login
    if (method === 'POST' && path === `${PREFIX}/login`) {
      const body = await readJsonBody(req);
      writeJson(res, 200, await auth.login(body['email'], body['password']));
      return true;
    }

    // GET /auth/me
    if (method === 'GET' && path === `${PREFIX}/me`) {
      writeJson(res, 200, await auth.currentUser(bearerOf(req)));
      return true;
    }

    // POST /auth/logout
    if (method === 'POST' && path === `${PREFIX}/logout`) {
      await auth.logout(bearerOf(req));
      res.statusCode = 204;
      res.end();
      return true;
    }

    writeJson(res, 404, { code: 'NOT_FOUND', message: `没有这个接口：${path}` });
    return true;
  } catch (error: unknown) {
    if (error instanceof AuthError) {
      writeJson(res, error.status, { code: error.code, message: error.message });
      return true;
    }
    throw error;
  }
}

function bearerOf(req: IncomingMessage): string | null {
  const authorization = req.headers.authorization ?? '';
  return authorization.startsWith('Bearer ') ? authorization.slice(7).trim() : null;
}

/**
 * 从消息文本里认出 @提及。
 *
 * **为什么只能从文本认**：消息结构里没有 `mentions` 字段——
 * 人类群聊就是这样，@ 是文本的一部分，不是元数据。
 *
 * 匹配两种写法：`@a-code`（actorId）和 `@代码助手`（显示名）。
 * 显示名匹配留给以后——现在消息里只存 actorId，人也只会打 actorId。
 */
function extractMentions(text: string, agentIds: readonly string[]): string[] {
  const found: string[] = [];
  for (const id of agentIds) {
    // 用边界判断，避免 @a-code 命中 @a-code2
    const pattern = new RegExp('@' + id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![\\w-])');
    if (pattern.test(text)) found.push(id);
  }
  return found;
}

/**
 * 把历史消息里的轨迹归一化到当前格式。
 *
 * **为什么需要**：`detail` 的格式变过一次——
 *   旧：`result.content` 截 1200 字符的**字符串**（JSON 文本）
 *   新：按类型判别的**对象**（matches / lines / entries / text）
 *
 * 旧消息直接喂给新渲染器时，`detail.kind` 是 undefined，
 * 于是模板匹配不到任何分支——**按钮在、内容空白**，
 * 看起来就是"展开是空的"。
 *
 * 这里在出口统一转换，前端不用感知历史格式。
 * 〔为什么放在服务端而不是前端〕因为格式是**数据契约**，
 * 契约的兼容应该收在边界上，而不是散在每个组件里。
 */
function normalizeTrace(raw: unknown): unknown {
  if (!Array.isArray(raw)) return null;
  return (raw as Array<Record<string, unknown>>).map((step) => {
    const tools = step['tools'];
    if (!Array.isArray(tools)) return step;
    return {
      ...step,
      tools: (tools as Array<Record<string, unknown>>).map((tool) => {
        const detail = tool['detail'];
        // 旧格式：字符串 → 包成 text
        if (typeof detail === 'string') {
          return { ...tool, detail: { kind: 'text', text: detail } };
        }
        return tool;
      }),
    };
  });
}
