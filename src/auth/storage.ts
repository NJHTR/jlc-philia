import type { AuthSession } from '../types/auth';

const TOKEN_KEY = 'gdjl.im.session';

export function readSession(): AuthSession | null {
  try {
    const stored = JSON.parse(sessionStorage.getItem(TOKEN_KEY) || 'null') as AuthSession | null;
    if (!stored?.accessToken || Date.parse(stored.expiresAt) <= Date.now()) {
      sessionStorage.removeItem(TOKEN_KEY);
      return null;
    }
    return stored;
  } catch {
    return null;
  }
}

export function readSessionToken(): string {
  return readSession()?.accessToken || '';
}

export function storeSession(session: AuthSession): void {
  sessionStorage.setItem(TOKEN_KEY, JSON.stringify(session));
}

export function clearSession(): void {
  sessionStorage.removeItem(TOKEN_KEY);
}