import { clearSession, readSessionToken, storeSession } from '../auth/storage';
import type { AuthSession, AuthUser, RegistrationInput } from '../types/auth';
import { apiRequest } from './client';

export { clearSession, readSessionToken, storeSession };
export type { AuthSession, AuthUser, RegistrationInput };

export function requestRegistrationCode(email: string): Promise<{ message: string }> {
  return apiRequest('/auth/registration-codes', { method: 'POST', body: { email } });
}

export function verifyRegistrationCode(email: string, code: string): Promise<{ verificationToken: string }> {
  return apiRequest('/auth/registration-codes/verify', { method: 'POST', body: { email, code } });
}

export function createRegisteredAccount(input: RegistrationInput): Promise<{ message: string }> {
  return apiRequest('/auth/registrations', { method: 'POST', body: input });
}

export function login(email: string, password: string): Promise<AuthSession> {
  return apiRequest('/auth/login', { method: 'POST', body: { email, password } });
}

export function getCurrentUser(): Promise<AuthUser> {
  return apiRequest('/auth/me', { auth: true });
}

export async function logout(): Promise<void> {
  try {
    await apiRequest<void>('/auth/logout', { method: 'POST', body: {}, auth: true });
  } finally {
    clearSession();
  }
}