export interface WorkspaceModule {
  key: string;
  title: string;
  description: string;
  iconPath: string;
}

export interface PublicWorkbench {
  organization: string;
  message: string;
  modules: WorkspaceModule[];
}

export interface WorkspaceUser {
  id: number;
  displayName: string;
  email: string;
  department: string | null;
  jobTitle: string | null;
  avatarColor: string | null;
  role: string;
}

export interface Project {
  id: number;
  name: string;
  category: string;
  location: string;
  status: string;
  progress: number;
  imageUrl: string;
  imageAlt: string;
  updatedAt: string;
}

export interface Announcement {
  id: number;
  title: string;
  body: string;
  publishedAt: string;
}

export interface WorkItem {
  id: number;
  type: string;
  title: string;
  detail: string;
  status: string;
  dueAt: string | null;
  moduleKey: string;
  updatedAt: string;
}

export interface WorkItemSummary {
  openCount: number;
  doneCount: number;
  items: WorkItem[];
}

export interface Activity {
  id: number;
  action: string;
  target: string;
  targetView: string;
  occurredAt: string;
}

export interface UnreadSummary {
  messages: number;
  mails: number;
  notifications: number;
}

export interface Workbench {
  user: WorkspaceUser;
  greeting: string;
  modules: WorkspaceModule[];
  projects: Project[];
  announcements: Announcement[];
  workItems: WorkItemSummary;
  recent: Activity[];
  unread: UnreadSummary;
}

export interface ModuleStat {
  label: string;
  value: string;
}

export interface ModuleItem {
  id: number;
  title: string;
  subtitle: string;
  status: string;
  metaLabel: string;
  metaValue: string;
  linkView: string;
  linkId: number | null;
  updatedAt: string | null;
}

export interface ModuleDetail {
  key: string;
  title: string;
  description: string;
  stats: ModuleStat[];
  items: ModuleItem[];
}

export type NotificationType = 'MESSAGE' | 'MAIL' | 'TASK' | 'REVIEW' | 'DOCUMENT' | 'SYSTEM';

export interface WorkspaceNotification {
  id: number;
  type: NotificationType;
  title: string;
  summary: string;
  targetView: string;
  targetId: number | null;
  read: boolean;
  createdAt: string;
}

export interface NotificationList {
  unreadCount: number;
  items: WorkspaceNotification[];
}

export interface SearchItem {
  kind: string;
  id: number;
  title: string;
  subtitle: string;
  view: string;
  targetId: number | null;
}

export interface SearchGroup {
  kind: string;
  label: string;
  items: SearchItem[];
}

export interface SearchResult {
  query: string;
  total: number;
  groups: SearchGroup[];
}