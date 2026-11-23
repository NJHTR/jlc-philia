import type { MailDetail, MailFolder, MailList, MailRecipientSuggestions } from '../types/mail';
import { apiRequest, withQuery } from './client';

export function listMailFolders(): Promise<MailFolder[]> {
  return apiRequest('/mail/folders', { auth: true });
}

export function listMails(folder: string): Promise<MailList> {
  return apiRequest(withQuery('/mail/mails', { folder }), { auth: true });
}

export function getMail(mailId: number): Promise<MailDetail> {
  return apiRequest(`/mail/mails/${mailId}`, { auth: true });
}

export function getRecipientSuggestions(): Promise<MailRecipientSuggestions> {
  return apiRequest('/mail/recipients/suggestions', { auth: true });
}

export function sendMail(recipientIds: number[], subject: string, body: string): Promise<MailDetail> {
  return apiRequest('/mail/mails', {
    method: 'POST',
    auth: true,
    body: { recipientIds, subject, body },
  });
}

export function replyMail(mailId: number, body: string): Promise<MailDetail> {
  return apiRequest(`/mail/mails/${mailId}/reply`, {
    method: 'POST',
    auth: true,
    body: { body },
  });
}

export function markMailRead(mailId: number): Promise<void> {
  return apiRequest(`/mail/mails/${mailId}/read`, { method: 'POST', auth: true, body: {} });
}

export function setMailStarred(mailId: number, starred: boolean): Promise<void> {
  return apiRequest(withQuery(`/mail/mails/${mailId}/star`, { starred }), {
    method: 'POST', auth: true, body: {},
  });
}

export function moveMail(mailId: number, folder: string): Promise<void> {
  return apiRequest(`/mail/mails/${mailId}/move`, {
    method: 'POST',
    auth: true,
    body: { folder },
  });
}
