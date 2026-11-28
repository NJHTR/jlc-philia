/**
 * 会话与消息的类型。
 *
 * **id 一律是 string。** 这不是偷懒——`local/` 的 id 本来就是语义化的字符串：
 * 会话是 `c1`，参与者是 `u-1` / `a-1`。把它们改成数字只会丢失可读性，
 * 还得在服务端造一层「数字 → 字符串」的映射表，而那张表必然过时。
 *
 * 原版（Java 后端）用数据库自增 Long，所以类型是 number；本地运行时没有数据库，
 * 也没有自增序列。**类型跟着事实走，不跟着旧实现走。**
 */

export interface ConversationSummary {
  id: string;
  name: string;
  avatarText: string;
  preview: string;
  latestSenderName: string | null;
  updatedAt: string;
  unreadCount: number;
  group: boolean;
}

export interface ConversationMember {
  id: string;
  name: string;
  initial: string;
  department: string | null;
  jobTitle: string | null;
  role: string;
  /** human / agent。本地运行时靠它区分人和 Agent。 */
  kind?: string;
  lastReadMessageId: string | null;
}

export interface ChatMessage {
  id: string;
  senderId: string;
  senderName: string;
  content: string;
  createdAt: string;
  own: boolean;
  system: boolean;
  /** text / burst / system / attachment……本地运行时有更多种类。 */
  kind?: string;
  burstId?: string | null;
  /**
   * 这条消息在回复哪一条（协作 §5.4）。
   *
   * **类型是 number 而不是 string**：它是消息的 seq（单调递增整数），
   * 不是 id。把 seq 当 string 会让 Map 查找与比较都出错。
   */
  replyToSeq?: number | null;
  /**
   * 这条消息是**怎么产生**的（工具轨迹）。
   *
   * 像 codex / Claude Code / DSH：哪个 agent 回复，轨迹就长在那条消息下面。
   * 默认收起——人先读它说的话，需要复盘时再展开看它调了什么。
   */
  trace?: TraceStep[] | null;
  /**
   * 这一轮的思维链（随消息落盘）。
   *
   * 流式时来自 SSE 增量；落盘后来自消息本身——所以刷新页面也能看到。
   */
  reasoning?: string | null;
  /**
   * 附件引用（R5）。
   *
   * 〔为什么是引用而不是内容〕按协作 §13.1，附件是**内容寻址**的
   * （`attachment/<sha256>-<name>`）。消息只存哈希与元信息，
   * 内容按需通过 `GET /api/v1/attachments/:sha256?conversationId=` 取。
   */
  refs?: MessageRef[];
}

/** 一条附件的元信息（与后端 `MessageRef` 同形）。 */
export interface MessageRef {
  /** 内容哈希（64 位十六进制）。 */
  sha256: string;
  name?: string;
  mime?: string;
  size?: number;
  /** 会话内相对路径，形如 `attachment/<sha256>-<name>`。 */
  path?: string;
  durationMs?: number;
  width?: number;
  height?: number;
  lang?: string;
  /** 缩略图/预览帧的 sha256。 */
  thumbSha256?: string;
}

/** 工具结果的可展开详情。按类型渲染，不是一段 JSON。 */
export type ToolDetail =
  | {
      kind: 'matches';
      total: number;
      files: number;
      scannedFiles: number;
      /** 实际扫过的文件名（有上限）。没有时为 undefined。 */
      scanned?: string[];
      /** 超出上限、没列出的文件数。 */
      scannedMore?: number;
      items: Array<{ path: string; line: number; text: string }>;
      truncated: boolean;
    }
  | {
      kind: 'lines';
      path: string;
      offset: number;
      totalLines: number;
      lines: string[];
      hasMore: boolean;
    }
  | { kind: 'entries'; items: Array<{ name: string; kind: string }>; truncated: boolean }
  | {
      /** 任务板列表（`list_tasks`）。 */
      kind: 'tasks';
      items: Array<{
        taskId: string;
        subject: string;
        mode: string;
        revision: number;
        remaining: number;
        accepted: string[];
        declined: Array<{ agentId: string; reason: string }>;
        state: string;
      }>;
      truncated: boolean;
    }
  | {
      /** 结构化 JSON（R4）：渲染层逐 token 着色、逐层折叠。 */
      kind: 'json';
      value: unknown;
    }
  | { kind: 'text'; text: string };

/** L2 步骤 + L3 证据指针（与服务端 TraceStepView 同形）。 */
export interface TraceStep {
  step: number;
  kind: 'tool' | 'decided' | 'invalid';
  outputTokens: number;
  cacheHitTokens: number;
  latencyMs: number;
  tools?: Array<{
    name: string;
    args: string;
    ok: boolean;
    code?: string;
    digest: string;
    /** 在过程块里的保留级别。Required 的步骤不折叠。 */
    retention?: 'Required' | 'Optional(Tool)' | 'Optional(Commentary)';
    /** 可展开的详情——结构化，按类型渲染。 */
    detail?: ToolDetail;
    truncated?: boolean;
    durationMs: number;
  }>;
  error?: string;
}

export interface ConversationDetail {
  id: string;
  name: string;
  group: boolean;
  members: ConversationMember[];
  messages: ChatMessage[];
}

export interface Contact {
  id: string;
  displayName: string;
  initial: string;
  email: string;
  department: string | null;
  jobTitle: string | null;
  avatarColor: string | null;
  /** human / agent。 */
  kind?: string;
}
