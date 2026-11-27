import type { ChatMessage, Contact, ConversationDetail, ConversationSummary } from '../types/chat';
import { apiRequest } from './client';

export function listConversations(): Promise<ConversationSummary[]> {
  return apiRequest('/chat/conversations', { auth: true });
}

export function listContacts(): Promise<Contact[]> {
  return apiRequest('/chat/contacts', { auth: true });
}

export function getConversation(id: string): Promise<ConversationDetail> {
  return apiRequest(`/chat/conversations/${id}`, { auth: true });
}

export function getConversationReadStates(id: string): Promise<ConversationDetail['members']> {
  return apiRequest(`/chat/conversations/${id}/read-states`, { auth: true });
}

export function createConversation(memberIds: string[], name?: string): Promise<ConversationDetail> {
  return apiRequest('/chat/conversations', {
    method: 'POST',
    auth: true,
    body: { memberIds, ...(name?.trim() ? { name: name.trim() } : {}) },
  });
}

export function sendMessage(conversationId: string, content: string): Promise<ChatMessage> {
  return apiRequest(`/chat/conversations/${conversationId}/messages`, {
    method: 'POST',
    auth: true,
    body: { content },
  });
}

export function markConversationRead(conversationId: string): Promise<void> {
  return apiRequest(`/chat/conversations/${conversationId}/read`, { method: 'POST', auth: true, body: {} });
}
