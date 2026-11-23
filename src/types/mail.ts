export type MailFolderKey = 'INBOX' | 'STARRED' | 'DRAFT' | 'SENT' | 'TRASH' | 'SPAM';

export interface MailFolder {
  key: MailFolderKey;
  label: string;
  total: number;
  unread: number;
}

export interface MailSummary {
  id: number;
  senderName: string;
  subject: string;
  preview: string;
  sentAt: string | null;
  read: boolean;
  starred: boolean;
}

export interface MailDetail {
  id: number;
  senderName: string;
  senderEmail: string;
  subject: string;
  body: string;
  sentAt: string | null;
  read: boolean;
  starred: boolean;
  folder: MailFolderKey;
}

export interface MailList {
  folder: MailFolderKey;
  label: string;
  items: MailSummary[];
}

export interface MailRecipientSuggestion {
  id: number;
  displayName: string;
  initial: string;
  email: string;
  department: string | null;
  jobTitle: string | null;
  avatarColor: string | null;
  sentCount: number;
  lastSentAt: string | null;
}

export interface MailRecipientSuggestions {
  frequent: MailRecipientSuggestion[];
  recent: MailRecipientSuggestion[];
}
