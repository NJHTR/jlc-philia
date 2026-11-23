import type {
  ModuleDetail, NotificationList, PublicWorkbench, SearchResult, Workbench,
} from '../types/workspace';
import { apiRequest, withQuery } from './client';

export function getPublicWorkbench(): Promise<PublicWorkbench> {
  return apiRequest('/public/workbench');
}

export function getWorkbench(): Promise<Workbench> {
  return apiRequest('/workbench', { auth: true });
}

export function completeWorkItem(itemId: number): Promise<void> {
  return apiRequest(`/workbench/items/${itemId}/complete`, { method: 'POST', auth: true, body: {} });
}

export function getModuleDetail(moduleKey: string): Promise<ModuleDetail> {
  return apiRequest(`/modules/${encodeURIComponent(moduleKey)}`, { auth: true });
}

export function getNotifications(limit = 20): Promise<NotificationList> {
  return apiRequest(withQuery('/notifications', { limit }), { auth: true });
}

export function getUnreadNotificationCount(): Promise<{ count: number }> {
  return apiRequest('/notifications/unread-count', { auth: true });
}

export function markNotificationRead(notificationId: number): Promise<void> {
  return apiRequest(`/notifications/${notificationId}/read`, { method: 'POST', auth: true, body: {} });
}

export function markAllNotificationsRead(): Promise<void> {
  return apiRequest('/notifications/read-all', { method: 'POST', auth: true, body: {} });
}

export function searchWorkspace(query: string): Promise<SearchResult> {
  return apiRequest(withQuery('/search', { q: query }), { auth: true });
}