export interface AuthUser {
  /** 会话里的身份（`u-1`），不是数据库自增 id——见 local/src/auth.ts 的说明。 */
  id: string;
  email: string;
  displayName: string;
  role: string;
  department?: string | null;
  jobTitle?: string | null;
  avatarColor?: string | null;
}

export interface AuthSession {
  accessToken: string;
  expiresAt: string;
  user: AuthUser;
}

export interface RegistrationInput {
  verificationToken: string;
  displayName: string;
  password: string;
  birthday: string;
  gender: string;
}