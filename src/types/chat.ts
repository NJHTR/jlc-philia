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
  replyToSeq?: string | null;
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
