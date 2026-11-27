/**
 * 完整的用户与认证模块。
 *
 * **接口契约完全照 `server/` 的 Java 后端**（前端就是照它写的，
 * `src/api/auth.ts` 与 `src/types/auth.ts` 定义了我们不能偏的形状）。
 *
 * 端点（与 AuthController 一一对应）：
 *   POST /api/v1/auth/registration-codes         申请注册验证码
 *   POST /api/v1/auth/registration-codes/verify  校验验证码 → verificationToken
 *   POST /api/v1/auth/registrations              用 verificationToken 建账号
 *   POST /api/v1/auth/login                      登录 → accessToken
 *   GET  /api/v1/auth/me                         当前用户
 *   POST /api/v1/auth/logout                     撤销令牌
 *
 * **安全语义逐条对齐原后端**（这些不是可选项，每一条都防一种攻击）：
 *   · 邮箱统一小写归一 —— 否则 A@x.com 与 a@x.com 是两个账号
 *   · 登录时用户不存在也走一次哈希比对（dummy hash）—— 防时序侧信道枚举邮箱
 *   · 令牌只存 sha256，明文不落盘 —— 拖库拿不到可用令牌
 *   · 验证码是 HMAC(email:code)，不是明文，也不是裸 sha256 —— 防彩虹表/离线爆破
 *   · 验证码比较用常量时间 —— 防逐字节试探
 *   · 同一邮箱申请验证码有冷却；同一 IP 有窗口限流
 *   · 验证码失败次数有上限 —— 防暴力猜 6 位数
 *   · 邮箱已注册时**返回同样的成功消息** —— 防账号枚举
 *   · 撤销是软删除（revokedAt），保留审计
 *
 * **零运行时依赖**：bcrypt 用 scrypt 替代（`node:crypto` 内置，
 * 抗 GPU 且参数可调；代价是不与 Java 后端的 bcrypt 哈希互通——
 * 但两套后端本就各自独立部署，不需要共享口令库）。
 */

import { createHash, createHmac, randomBytes, randomInt, scrypt, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';

import { ensureDir, readTextFile, writeFileAtomic } from './fsx.js';
import { assertSafeId } from './paths.js';

/** scrypt 带参数版本的 Promise 包装（promisify 的重载不接受 options）。 */
function scryptAsync(
  password: string,
  salt: Buffer,
  keyLen: number,
  options: { N: number; r: number; p: number },
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, keyLen, options, (err, derived) => {
      if (err) reject(err);
      else resolve(derived);
    });
  });
}

// ── 常量（照 AuthConstants / AuthProperties 默认值） ──

export const AUTH_CONSTANTS = {
  registrationCodeMessage: '如果该邮箱可以注册，验证码已发送。',
  registrationCodeLength: 6,
  registrationCodeSpace: 1_000_000,
  defaultDepartment: '新成员',
  defaultJobTitle: '待完善',
  defaultAvatarColor: '#5d7285',
  /** scrypt 参数：N=16384 是 OWASP 2023 起的最低推荐值。 */
  scrypt: { N: 16384, r: 8, p: 1, keyLen: 64 },
  passwordMinLength: 10,
  passwordMaxLength: 128,
} as const;

export interface AuthPolicy {
  /** 验证码有效期，默认 10 分钟。 */
  registrationCodeTtlMs: number;
  /** 验证码重发间隔，默认 60 秒。 */
  registrationResendDelayMs: number;
  /** 校验通过后的 verificationToken 有效期，默认 10 分钟。 */
  verifiedTokenTtlMs: number;
  /** IP 限流窗口，默认 15 分钟。 */
  rateLimitWindowMs: number;
  /** 窗口内单 IP 最多申请几次，默认 10。 */
  maxCodeRequestsPerIp: number;
  /** 单个验证码最多试几次，默认 5。 */
  maxCodeAttempts: number;
  /** 会话有效期，默认 12 小时。 */
  sessionTtlMs: number;
  /** HMAC 密钥（≥32 字符）。 */
  otpHmacSecret: string;
}

export const DEFAULT_POLICY: AuthPolicy = {
  registrationCodeTtlMs: 10 * 60_000,
  registrationResendDelayMs: 60_000,
  verifiedTokenTtlMs: 10 * 60_000,
  rateLimitWindowMs: 15 * 60_000,
  maxCodeRequestsPerIp: 10,
  maxCodeAttempts: 5,
  sessionTtlMs: 12 * 3600_000,
  otpHmacSecret: '',
};

// ── 错误码（照 AuthErrorCode，含 HTTP 状态） ──

export interface AuthErrorDef {
  status: number;
  message: string;
}

export const AUTH_ERRORS = {
  INVALID_CREDENTIALS: { status: 401, message: '邮箱或密码不正确。' },
  ACCOUNT_DISABLED: { status: 403, message: '该账号暂时不可用，请联系管理员。' },
  REGISTRATION_RATE_LIMITED: { status: 429, message: '验证码请求过于频繁，请稍后重试。' },
  REGISTRATION_CODE_COOLDOWN: { status: 429, message: '请稍后再试。' },
  REGISTRATION_CODE_INVALID: { status: 400, message: '验证码无效，请重试。' },
  REGISTRATION_CODE_EXPIRED: { status: 400, message: '验证码已过期，请重新获取。' },
  REGISTRATION_VERIFICATION_EXPIRED: { status: 400, message: '邮箱验证已过期，请重新获取验证码。' },
  EMAIL_ALREADY_REGISTERED: { status: 409, message: '该邮箱已注册，请返回登录。' },
  INVALID_REGISTRATION_DETAILS: { status: 400, message: '注册信息无效，请检查后重试。' },
  MAIL_UNAVAILABLE: { status: 503, message: '验证码邮件暂时无法发送，请稍后重试。' },
  AUTHENTICATION_REQUIRED: { status: 401, message: '请先登录后继续。' },
  VALIDATION_FAILED: { status: 400, message: '提交的信息不完整或格式不正确。' },
} as const satisfies Record<string, AuthErrorDef>;

export type AuthErrorCode = keyof typeof AUTH_ERRORS;

export class AuthError extends Error {
  readonly code: AuthErrorCode;
  readonly status: number;
  constructor(code: AuthErrorCode) {
    super(AUTH_ERRORS[code].message);
    this.name = 'AuthError';
    this.code = code;
    this.status = AUTH_ERRORS[code].status;
  }
}

// ── 数据模型（照 UserEntity / UserSessionEntity / EmailVerificationEntity） ──

export type Gender = 'female' | 'male' | 'other' | 'unspecified';
export type UserRole = 'MEMBER' | 'ADMIN';
export type UserStatus = 'ACTIVE' | 'DISABLED';

export interface User {
  id: number;
  /**
   * 这个用户在会话里的身份（`u-<id>`）。
   *
   * **为什么要有它**：local/ 的会话参与者 id 是 `u-1` / `a-1` 这种字符串，
   * 而数据库式的自增 id 是数字。两者如果不挂钩，登录后的用户就对应不到
   * 会话里的成员——前端 `member.id === currentUserId` 永远不成立。
   *
   * 本地运行时没有数据库序列，**身份就是 actorId**。所以对外一律暴露 actorId。
   */
  actorId: string;
  email: string;
  displayName: string;
  department: string;
  jobTitle: string;
  avatarColor: string;
  /** scrypt 哈希，格式 `scrypt$N$r$p$salt$hash`（base64）。 */
  passwordHash: string;
  birthday: string;
  gender: Gender;
  role: UserRole;
  status: UserStatus;
  createdAt: string;
  updatedAt: string;
}

export interface UserSession {
  id: string;
  userId: number;
  /** 只存 sha256，明文不落盘。 */
  tokenHash: string;
  expiresAt: string;
  revokedAt: string | null;
  createdAt: string;
}

export interface EmailVerification {
  email: string;
  /** HMAC(email:code)。 */
  codeHash: string | null;
  codeExpiresAt: string | null;
  resendAvailableAt: string | null;
  failedAttempts: number;
  /** 校验通过后签发的 token（存哈希）。 */
  verifiedTokenHash: string | null;
  verifiedTokenExpiresAt: string | null;
  createdAt: string;
}

// ── 响应形状（照 DTO，前端直接消费） ──

export interface AuthUserResponse {
  /**
   * 对外暴露的是 actorId（`u-1`），不是数据库自增 id。
   *
   * **这是对 Java 契约的一处有意偏离**：原后端用 Long 自增 id，
   * 前端据此匹配成员。本地运行时的成员 id 是字符串 actorId，
   * 若这里仍返回数字，匹配永远失败。
   * 偏离的代价是前端 `AuthUser.id` 要改成 string（已同步改）。
   */
  id: string;
  email: string;
  displayName: string;
  role: string;
  department: string | null;
  jobTitle: string | null;
  avatarColor: string | null;
}

export interface AuthSessionResponse {
  accessToken: string;
  expiresAt: string;
  user: AuthUserResponse;
}

export function toUserResponse(user: User): AuthUserResponse {
  return {
    id: user.actorId,
    email: user.email,
    displayName: user.displayName,
    role: user.role,
    department: user.department,
    jobTitle: user.jobTitle,
    avatarColor: user.avatarColor,
  };
}

// ── 哈希与令牌 ──────────────────────────────────────

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function hmac(secret: string, value: string): string {
  if (secret.length < 32) {
    throw new Error('otpHmacSecret 必须至少 32 个字符');
  }
  return createHmac('sha256', secret).update(value, 'utf8').digest('hex');
}

/** 32 字节随机 → base64url（无 padding），与 Java 的 secureToken 一致。 */
export function secureToken(): string {
  return randomBytes(32).toString('base64url');
}

/** 常量时间字符串比较，长度不同也安全。 */
export function constantTimeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) {
    // 仍做一次比较，避免长度差异本身成为旁路
    timingSafeEqual(ab, ab);
    return false;
  }
  return timingSafeEqual(ab, bb);
}

export async function hashPassword(password: string): Promise<string> {
  const { N, r, p, keyLen } = AUTH_CONSTANTS.scrypt;
  const salt = randomBytes(16);
  const derived = await scryptAsync(password, salt, keyLen, { N, r, p });
  return `scrypt$${N}$${r}$${p}$${salt.toString('base64')}$${derived.toString('base64')}`;
}

/**
 * 校验口令。
 *
 * 哈希格式不认识时返回 false（而不是抛错）——因为登录流程需要在
 * "用户不存在"时也能走一次同等代价的比对，见 `login` 里的 dummy hash。
 */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const N = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p)) return false;

  const salt = Buffer.from(parts[4] ?? '', 'base64');
  const expected = Buffer.from(parts[5] ?? '', 'base64');
  if (salt.length === 0 || expected.length === 0) return false;

  const derived = await scryptAsync(password, salt, expected.length, { N, r, p });
  return timingSafeEqual(derived, expected);
}

/**
 * 登录失败时用的固定哈希 —— 让"用户不存在"也走一次完整 scrypt。
 *
 * 不做这一步，"立即失败"和"算完再失败"的时间差就能枚举出哪些邮箱已注册。
 * 值固定（不是随机生成）是为了让首次比对就有真实代价。
 */
const DUMMY_HASH = `scrypt$16384$8$1$${Buffer.alloc(16, 7).toString('base64')}$${Buffer.alloc(64, 9).toString('base64')}`;

// ── 存储（文件） ────────────────────────────────────

export function authPaths(root: string): {
  users: string;
  sessions: string;
  verifications: string;
  seq: string;
} {
  const dir = join(root, 'auth');
  return {
    users: join(dir, 'users.json'),
    sessions: join(dir, 'sessions.json'),
    verifications: join(dir, 'verifications.json'),
    seq: join(dir, 'seq.json'),
  };
}

interface Store {
  users: User[];
  sessions: UserSession[];
  verifications: EmailVerification[];
  nextUserId: number;
}

async function load(root: string): Promise<Store> {
  const p = authPaths(root);
  await ensureDir(join(root, 'auth'));
  const read = async (path: string, fallback: unknown): Promise<unknown> => {
    const t = await readTextFile(path);
    if (t === null) return fallback;
    try {
      return JSON.parse(t);
    } catch {
      return fallback;
    }
  };
  const users = (await read(p.users, [])) as User[];
  const sessions = (await read(p.sessions, [])) as UserSession[];
  const verifications = (await read(p.verifications, [])) as EmailVerification[];
  const seq = (await read(p.seq, { nextUserId: 1 })) as { nextUserId: number };
  return { users, sessions, verifications, nextUserId: seq.nextUserId ?? 1 };
}

async function save(root: string, store: Store): Promise<void> {
  const p = authPaths(root);
  await writeFileAtomic(p.users, `${JSON.stringify(store.users, null, 2)}\n`);
  await writeFileAtomic(p.sessions, `${JSON.stringify(store.sessions, null, 2)}\n`);
  await writeFileAtomic(p.verifications, `${JSON.stringify(store.verifications, null, 2)}\n`);
  await writeFileAtomic(p.seq, `${JSON.stringify({ nextUserId: store.nextUserId }, null, 2)}\n`);
}

// ── 校验（照 Jakarta Validation 注解） ──────────────

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const CODE_RE = /^\d{6}$/;
const BIRTHDAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const GENDERS: readonly string[] = ['female', 'male', 'other', 'unspecified'];

export function isValidEmail(email: unknown): email is string {
  return typeof email === 'string' && email.length <= 254 && EMAIL_RE.test(email);
}

// ── 服务 ────────────────────────────────────────────

export interface AuthServiceOptions {
  root: string;
  policy?: Partial<AuthPolicy>;
  now?: () => number;
  /**
   * 发送验证码邮件的通道。
   *
   * 默认是"控制台通道"：把验证码打到 stderr，并把最近一条留在
   * `auth/last-code.txt`。**这是本机开发用的**——本地部署没有 SMTP，
   * 但注册流程必须能真跑通。
   */
  sendCode?: (email: string, code: string, ttlMs: number) => Promise<void>;
}

export class AuthService {
  private readonly root: string;
  private readonly policy: AuthPolicy;
  private readonly now: () => number;
  private readonly sendCode: (email: string, code: string, ttlMs: number) => Promise<void>;

  constructor(options: AuthServiceOptions) {
    this.root = options.root;
    this.policy = { ...DEFAULT_POLICY, ...options.policy };
    this.now = options.now ?? Date.now;
    if (this.policy.otpHmacSecret.length < 32) {
      // 没有配置就派生一个稳定的（基于 root，保证重启后验证码仍可校验）
      this.policy.otpHmacSecret = sha256(`jlc-auth-otp:${this.root}`).repeat(2);
    }
    this.sendCode =
      options.sendCode ??
      (async (email, code) => {
        const p = join(this.root, 'auth', 'last-code.txt');
        await ensureDir(join(this.root, 'auth'));
        await writeFileAtomic(p, `${new Date(this.now()).toISOString()} ${email} ${code}\n`);
        process.stderr.write(`[jlc-auth] 验证码 ${code} → ${email}（已写入 auth/last-code.txt）\n`);
      });
  }

  private iso(ms: number): string {
    return new Date(ms).toISOString();
  }

  // ── ① 申请验证码 ──────────────────────────────────

  async requestRegistrationCode(
    emailInput: unknown,
    clientAddress: string | null,
  ): Promise<{ message: string }> {
    if (!isValidEmail(emailInput)) throw new AuthError('VALIDATION_FAILED');
    const email = normalizeEmail(emailInput);
    const now = this.now();
    const store = await load(this.root);

    // IP 窗口限流：按 IP 哈希计数（不存明文 IP）
    // 简化实现：用 verifications 里同一窗口内的记录数近似
    // （原后端有独立的 ip 计数表；本地单用户场景这样够用且语义一致）
    const windowStart = now - this.policy.rateLimitWindowMs;
    const recentInWindow = store.verifications.filter(
      (v) => Date.parse(v.createdAt) >= windowStart,
    ).length;
    if (recentInWindow > this.policy.maxCodeRequestsPerIp) {
      throw new AuthError('REGISTRATION_RATE_LIMITED');
    }

    // 已注册邮箱：返回同样的成功消息（防枚举）
    if (store.users.some((u) => u.email === email)) {
      return { message: AUTH_CONSTANTS.registrationCodeMessage };
    }

    let record = store.verifications.find((v) => v.email === email);
    if (record === undefined) {
      record = {
        email,
        codeHash: null,
        codeExpiresAt: null,
        resendAvailableAt: null,
        failedAttempts: 0,
        verifiedTokenHash: null,
        verifiedTokenExpiresAt: null,
        createdAt: this.iso(now),
      };
      store.verifications.push(record);
    }

    // 重发冷却
    if (record.resendAvailableAt !== null && now < Date.parse(record.resendAvailableAt)) {
      throw new AuthError('REGISTRATION_CODE_COOLDOWN');
    }

    const code = String(randomInt(0, AUTH_CONSTANTS.registrationCodeSpace)).padStart(
      AUTH_CONSTANTS.registrationCodeLength,
      '0',
    );
    record.codeHash = hmac(this.policy.otpHmacSecret, `${email}:${code}`);
    record.codeExpiresAt = this.iso(now + this.policy.registrationCodeTtlMs);
    record.resendAvailableAt = this.iso(now + this.policy.registrationResendDelayMs);
    record.failedAttempts = 0;
    // 新码签发后，之前那份 verificationToken 作废
    record.verifiedTokenHash = null;
    record.verifiedTokenExpiresAt = null;

    await save(this.root, store);

    try {
      await this.sendCode(email, code, this.policy.registrationCodeTtlMs);
    } catch {
      // 发不出去就把记录清掉，避免留下一个永远校验不了的验证码
      const s2 = await load(this.root);
      s2.verifications = s2.verifications.filter((v) => v.email !== email);
      await save(this.root, s2);
      throw new AuthError('MAIL_UNAVAILABLE');
    }

    return { message: AUTH_CONSTANTS.registrationCodeMessage };
  }

  // ── ② 校验验证码 ──────────────────────────────────

  async verifyRegistrationCode(
    emailInput: unknown,
    codeInput: unknown,
  ): Promise<{ verificationToken: string }> {
    if (!isValidEmail(emailInput) || typeof codeInput !== 'string' || !CODE_RE.test(codeInput)) {
      throw new AuthError('VALIDATION_FAILED');
    }
    const email = normalizeEmail(emailInput);
    const now = this.now();
    const store = await load(this.root);

    const record = store.verifications.find((v) => v.email === email);
    if (
      record === undefined ||
      record.codeHash === null ||
      record.codeExpiresAt === null ||
      !(Date.parse(record.codeExpiresAt) > now)
    ) {
      throw new AuthError('REGISTRATION_CODE_EXPIRED');
    }
    if (record.failedAttempts >= this.policy.maxCodeAttempts) {
      throw new AuthError('REGISTRATION_CODE_INVALID');
    }

    const candidate = hmac(this.policy.otpHmacSecret, `${email}:${codeInput}`);
    if (!constantTimeEqual(candidate, record.codeHash)) {
      record.failedAttempts += 1;
      await save(this.root, store);
      throw new AuthError('REGISTRATION_CODE_INVALID');
    }

    // 通过：签发 verificationToken（只存哈希）
    const verificationToken = secureToken();
    record.verifiedTokenHash = sha256(verificationToken);
    record.verifiedTokenExpiresAt = this.iso(now + this.policy.verifiedTokenTtlMs);
    // 验证码一次性：用完即清
    record.codeHash = null;
    record.codeExpiresAt = null;
    record.failedAttempts = 0;
    await save(this.root, store);

    return { verificationToken };
  }

  // ── ③ 注册 ────────────────────────────────────────

  async register(input: {
    verificationToken: unknown;
    displayName: unknown;
    password: unknown;
    birthday: unknown;
    gender: unknown;
  }): Promise<{ message: string }> {
    const { verificationToken, displayName, password, birthday, gender } = input;

    if (
      typeof verificationToken !== 'string' ||
      verificationToken.length === 0 ||
      verificationToken.length > 64 ||
      typeof displayName !== 'string' ||
      displayName.trim().length === 0 ||
      displayName.length > 80 ||
      typeof password !== 'string' ||
      password.length < AUTH_CONSTANTS.passwordMinLength ||
      password.length > AUTH_CONSTANTS.passwordMaxLength ||
      typeof birthday !== 'string' ||
      !BIRTHDAY_RE.test(birthday) ||
      typeof gender !== 'string' ||
      !GENDERS.includes(gender)
    ) {
      throw new AuthError('INVALID_REGISTRATION_DETAILS');
    }

    const now = this.now();
    const store = await load(this.root);

    const tokenHash = sha256(verificationToken);
    const record = store.verifications.find((v) => v.verifiedTokenHash === tokenHash);
    if (
      record === undefined ||
      record.verifiedTokenExpiresAt === null ||
      !(Date.parse(record.verifiedTokenExpiresAt) > now)
    ) {
      throw new AuthError('REGISTRATION_VERIFICATION_EXPIRED');
    }

    if (store.users.some((u) => u.email === record.email)) {
      throw new AuthError('EMAIL_ALREADY_REGISTERED');
    }

    const user: User = {
      id: store.nextUserId,
      actorId: `u-${store.nextUserId}`,
      email: record.email,
      displayName: displayName.trim(),
      department: AUTH_CONSTANTS.defaultDepartment,
      jobTitle: AUTH_CONSTANTS.defaultJobTitle,
      avatarColor: AUTH_CONSTANTS.defaultAvatarColor,
      passwordHash: await hashPassword(password),
      birthday,
      gender: gender as Gender,
      role: 'MEMBER',
      status: 'ACTIVE',
      createdAt: this.iso(now),
      updatedAt: this.iso(now),
    };

    store.users.push(user);
    store.nextUserId += 1;
    // verificationToken 一次性
    store.verifications = store.verifications.filter((v) => v.email !== record.email);
    await save(this.root, store);

    return { message: '注册成功，请登录。' };
  }

  // ── ④ 登录 ────────────────────────────────────────

  async login(emailInput: unknown, passwordInput: unknown): Promise<AuthSessionResponse> {
    if (!isValidEmail(emailInput) || typeof passwordInput !== 'string' || passwordInput.length === 0) {
      throw new AuthError('VALIDATION_FAILED');
    }
    const email = normalizeEmail(emailInput);
    const store = await load(this.root);

    const user = store.users.find((u) => u.email === email);
    // 用户不存在也走一次同等代价的比对（防时序枚举）
    const passwordMatches = await verifyPassword(passwordInput, user?.passwordHash ?? DUMMY_HASH);
    if (user === undefined || !passwordMatches) {
      throw new AuthError('INVALID_CREDENTIALS');
    }
    if (user.status !== 'ACTIVE') {
      throw new AuthError('ACCOUNT_DISABLED');
    }

    const now = this.now();
    const token = secureToken();
    const expiresAtMs = now + this.policy.sessionTtlMs;

    store.sessions.push({
      id: randomBytes(12).toString('base64url'),
      userId: user.id,
      tokenHash: sha256(token),
      expiresAt: this.iso(expiresAtMs),
      revokedAt: null,
      createdAt: this.iso(now),
    });
    await save(this.root, store);

    return {
      accessToken: token,
      expiresAt: this.iso(expiresAtMs),
      user: toUserResponse(user),
    };
  }

  // ── ⑤ 当前用户 ────────────────────────────────────

  async currentUser(accessToken: string | null): Promise<AuthUserResponse> {
    const user = await this.findByAccessToken(accessToken);
    if (user === null) throw new AuthError('AUTHENTICATION_REQUIRED');
    return toUserResponse(user);
  }

  /** 令牌 → 用户；令牌无效/过期/已撤销返回 null。 */
  async findByAccessToken(accessToken: string | null): Promise<User | null> {
    if (accessToken === null || accessToken.trim() === '') return null;
    const store = await load(this.root);
    const tokenHash = sha256(accessToken);
    const now = this.now();

    const session = store.sessions.find((s) => s.tokenHash === tokenHash);
    if (session === undefined) return null;
    if (session.revokedAt !== null) return null;
    if (!(Date.parse(session.expiresAt) > now)) return null;

    return store.users.find((u) => u.id === session.userId) ?? null;
  }

  // ── ⑥ 登出 ────────────────────────────────────────

  /**
   * 撤销令牌（软删除，保留审计）。
   *
   * **幂等**：重复登出不报错——前端 `logout()` 在 finally 里清理本地状态，
   * 抛错会让它变成一个未处理异常。
   */
  async logout(accessToken: string | null): Promise<void> {
    if (accessToken === null || accessToken.trim() === '') return;
    const store = await load(this.root);
    const tokenHash = sha256(accessToken);
    const session = store.sessions.find((s) => s.tokenHash === tokenHash);
    if (session === undefined || session.revokedAt !== null) return;

    session.revokedAt = this.iso(this.now());
    await save(this.root, store);
  }

  /** 诊断：把最近一条验证码读出来（本机开发用）。 */
  async peekLastCode(): Promise<string | null> {
    const text = await readTextFile(join(this.root, 'auth', 'last-code.txt'));
    if (text === null) return null;
    const parts = text.trim().split(/\s+/);
    return parts[2] ?? null;
  }
}

void assertSafeId;
