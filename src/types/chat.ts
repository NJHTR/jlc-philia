export interface ConversationSummary {
  id: number;
  name: string;
  avatarText: string;
  preview: string;
  latestSenderName: string | null;
  updatedAt: string;
  unreadCount: number;
  group: boolean;
}

export interface ConversationMember {
  id: number;
  name: string;
  initial: string;
  department: string | null;
  jobTitle: string | null;
  role: string;
  lastReadMessageId: number | null;
}

export interface ChatMessage {
  id: number;
  senderId: number;
  senderName: string;
  content: string;
  createdAt: string;
  own: boolean;
  system: boolean;
}

export interface ConversationDetail {
  id: number;
  name: string;
  group: boolean;
  members: ConversationMember[];
  messages: ChatMessage[];
}

export interface Contact {
  id: number;
  displayName: string;
  initial: string;
  email: string;
  department: string | null;
  jobTitle: string | null;
  avatarColor: string | null;
}
