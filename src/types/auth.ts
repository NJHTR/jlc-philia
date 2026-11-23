export interface AuthUser {
  id: number;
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