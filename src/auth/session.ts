import { reactive } from 'vue';
import { clearSession, getCurrentUser, readSessionToken, storeSession, type AuthSession, type AuthUser } from '../api/auth';

interface AuthState {
  status: 'checking' | 'authenticated' | 'anonymous';
  user: AuthUser | null;
}

export const authState = reactive<AuthState>({ status: 'checking', user: null });

let initialization: Promise<boolean> | undefined;

export function initializeSession(): Promise<boolean> {
  if (!initialization) {
    initialization = (async () => {
      if (!readSessionToken()) {
        authState.user = null;
        authState.status = 'anonymous';
        return false;
      }
      try {
        authState.user = await getCurrentUser();
        authState.status = 'authenticated';
        return true;
      } catch {
        clearSession();
        authState.user = null;
        authState.status = 'anonymous';
        return false;
      }
    })();
  }
  return initialization;
}

export function acceptSession(session: AuthSession): void {
  storeSession(session);
  authState.user = session.user;
  authState.status = 'authenticated';
  initialization = Promise.resolve(true);
}

export function clearAuthState(): void {
  clearSession();
  authState.user = null;
  authState.status = 'anonymous';
  initialization = Promise.resolve(false);
}

window.addEventListener('im:session-expired', () => clearAuthState());