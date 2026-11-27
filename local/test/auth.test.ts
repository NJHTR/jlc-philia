/**
 * 用户认证模块测试。
 *
 * **每条测试对应一种真实攻击的防护**，不是"函数能跑"：
 *   ① 账号枚举（申请验证码时已注册邮箱也返回成功）
 *   ② 时序侧信道（用户不存在也走一次哈希比对）
 *   ③ 令牌拖库（只存 sha256，明文不落盘）
 *   ④ 验证码离线爆破（HMAC 而不是裸 sha256）
 *   ⑤ 验证码在线爆破（失败次数上限）
 *   ⑥ 验证码重放（一次性）
 *   ⑦ 令牌重放（登出后失效）
 *   ⑧ 邮箱大小写绕过（统一归一）
 *   ⑨ 过期（验证码 / verificationToken / 会话）
 *   ⑩ 重发轰炸（冷却）
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  AuthService,
  AuthError,
  authPaths,
  normalizeEmail,
  hashPassword,
  verifyPassword,
  sha256,
  secureToken,
  constantTimeEqual,
  toUserResponse,
  AUTH_CONSTANTS,
  type AuthErrorCode,
} from '../src/auth.js';

/** 捕获最近发出的验证码（不依赖落盘，测试更稳）。 */
let capturedCode = '';

async function withAuth(
  fn: (ctx: { root: string; auth: AuthService; setNow: (ms: number) => void }) => Promise<void>,
  policy: Record<string, number> = {},
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'jlc-auth-'));
  let current = Date.parse('2026-01-01T00:00:00Z');
  capturedCode = '';
  const auth = new AuthService({
    root,
    policy: { otpHmacSecret: 'x'.repeat(40), ...policy },
    now: () => current,
    sendCode: async (_email, code) => {
      capturedCode = code;
    },
  });
  try {
    await fn({
      root,
      auth,
      setNow: (ms) => {
        current = ms;
      },
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** 走完整注册流程的便捷封装。 */
async function registerUser(
  auth: AuthService,
  email: string,
  password: string,
  displayName = '老王',
): Promise<void> {
  await auth.requestRegistrationCode(email, '127.0.0.1');
  const code = capturedCode;
  assert.ok(code.length === 6, '应捕获到 6 位验证码');
  const { verificationToken } = await auth.verifyRegistrationCode(email, code);
  await auth.register({
    verificationToken,
    displayName,
    password,
    birthday: '1990-01-01',
    gender: 'male',
  });
}

function expectAuthError(code: AuthErrorCode) {
  return (e: unknown) => e instanceof AuthError && e.code === code;
}

// ══════════════════════════════════════════════════
// ① 账号枚举
// ══════════════════════════════════════════════════

test('★ 防枚举：已注册邮箱申请验证码，返回同样的成功消息', async () => {
  await withAuth(async ({ auth }) => {
    await registerUser(auth, 'taken@example.com', 'password123456');

    const r = await auth.requestRegistrationCode('taken@example.com', '1.1.1.1');
    assert.equal(r.message, AUTH_CONSTANTS.registrationCodeMessage, '不能暴露"已注册"');
  });
});

// ══════════════════════════════════════════════════
// ② 时序侧信道
// ══════════════════════════════════════════════════

test('★ 防时序：用户不存在与口令错误返回同一个错误码', async () => {
  await withAuth(async ({ auth }) => {
    await registerUser(auth, 'real@example.com', 'password123456');

    await assert.rejects(() => auth.login('nobody@example.com', 'whatever123456'), expectAuthError('INVALID_CREDENTIALS'));
    await assert.rejects(() => auth.login('real@example.com', 'wrongpassword'), expectAuthError('INVALID_CREDENTIALS'));
  });
});

test('★ 防时序：不存在的用户也会走一次 scrypt（代价相同）', async () => {
  await withAuth(async ({ auth }) => {
    const t0 = Date.now();
    await auth.login('nobody@example.com', 'x'.repeat(20)).catch(() => undefined);
    const ghost = Date.now() - t0;

    await registerUser(auth, 'real@example.com', 'password123456');
    const t1 = Date.now();
    await auth.login('real@example.com', 'wrongpassword').catch(() => undefined);
    const real = Date.now() - t1;

    // 只要求量级相当，不要求精确（CI 抖动）
    assert.ok(ghost > 1, `不存在的用户也应耗时（实际 ${ghost}ms）`);
    const ratio = Math.max(ghost, real) / Math.max(1, Math.min(ghost, real));
    assert.ok(ratio < 10, `两次耗时应同量级（ghost=${ghost}ms real=${real}ms）`);
  });
});

// ══════════════════════════════════════════════════
// ③ 令牌拖库
// ══════════════════════════════════════════════════

test('★ 防拖库：sessions.json 里只有令牌哈希，没有明文', async () => {
  await withAuth(async ({ root, auth }) => {
    await registerUser(auth, 'a@example.com', 'password123456');
    const s = await auth.login('a@example.com', 'password123456');

    const raw = await readFile(authPaths(root).sessions, 'utf8');
    assert.ok(!raw.includes(s.accessToken), '明文令牌绝不能落盘');
    assert.ok(raw.includes(sha256(s.accessToken)), '应存 sha256');
  });
});

test('★ 防拖库：users.json 里没有明文口令', async () => {
  await withAuth(async ({ root, auth }) => {
    await registerUser(auth, 'a@example.com', 'my-secret-password');
    const raw = await readFile(authPaths(root).users, 'utf8');
    assert.ok(!raw.includes('my-secret-password'), '口令不能落盘');
    assert.ok(raw.includes('scrypt$'), '应存 scrypt 哈希');
  });
});

// ══════════════════════════════════════════════════
// ④ 验证码离线爆破
// ══════════════════════════════════════════════════

test('★ 验证码存的是 HMAC 而不是明文', async () => {
  await withAuth(async ({ root, auth }) => {
    await auth.requestRegistrationCode('a@example.com', '1.1.1.1');
    const code = capturedCode;
    assert.ok(code);

    const raw = await readFile(authPaths(root).verifications, 'utf8');
    assert.ok(!raw.includes(`:${code}`), '不能出现 "邮箱:验证码" 明文');
    assert.ok(!raw.includes(`"${code}"`), '不能出现裸验证码');
  });
});

// ══════════════════════════════════════════════════
// ⑤ 验证码在线爆破
// ══════════════════════════════════════════════════

test('★ 防爆破：错误 5 次后即使输对也被拒', async () => {
  await withAuth(async ({ auth }) => {
    await auth.requestRegistrationCode('a@example.com', '1.1.1.1');
    const code = capturedCode;
    assert.ok(code);
    const wrong = code === '000000' ? '111111' : '000000';

    for (let i = 0; i < 5; i += 1) {
      await assert.rejects(() => auth.verifyRegistrationCode('a@example.com', wrong), expectAuthError('REGISTRATION_CODE_INVALID'));
    }
    // 第 6 次即使输对也拒
    await assert.rejects(() => auth.verifyRegistrationCode('a@example.com', code), expectAuthError('REGISTRATION_CODE_INVALID'));
  });
});

// ══════════════════════════════════════════════════
// ⑥ 验证码重放
// ══════════════════════════════════════════════════

test('★ 验证码一次性：用过后不能再用', async () => {
  await withAuth(async ({ auth }) => {
    await auth.requestRegistrationCode('a@example.com', '1.1.1.1');
    const code = capturedCode;
    assert.ok(code);
    await auth.verifyRegistrationCode('a@example.com', code);

    await assert.rejects(() => auth.verifyRegistrationCode('a@example.com', code), expectAuthError('REGISTRATION_CODE_EXPIRED'));
  });
});

test('★ verificationToken 一次性：注册后不能复用', async () => {
  await withAuth(async ({ auth }) => {
    await auth.requestRegistrationCode('a@example.com', '1.1.1.1');
    const code = capturedCode;
    assert.ok(code);
    const { verificationToken } = await auth.verifyRegistrationCode('a@example.com', code);

    const input = {
      verificationToken,
      displayName: '老王',
      password: 'password123456',
      birthday: '1990-01-01',
      gender: 'male',
    };
    await auth.register(input);
    await assert.rejects(() => auth.register(input), expectAuthError('REGISTRATION_VERIFICATION_EXPIRED'));
  });
});

// ══════════════════════════════════════════════════
// ⑦ 令牌重放
// ══════════════════════════════════════════════════

test('★ 登出后令牌立刻失效', async () => {
  await withAuth(async ({ auth }) => {
    await registerUser(auth, 'a@example.com', 'password123456');
    const s = await auth.login('a@example.com', 'password123456');

    assert.equal((await auth.currentUser(s.accessToken)).email, 'a@example.com');
    await auth.logout(s.accessToken);
    await assert.rejects(() => auth.currentUser(s.accessToken), expectAuthError('AUTHENTICATION_REQUIRED'));
  });
});

test('登出是幂等的：重复登出不报错', async () => {
  await withAuth(async ({ auth }) => {
    await registerUser(auth, 'a@example.com', 'password123456');
    const s = await auth.login('a@example.com', 'password123456');
    await auth.logout(s.accessToken);
    await auth.logout(s.accessToken); // 不该抛
    await auth.logout(null); // 也不该抛
    assert.ok(true);
  });
});

test('★ 篡改令牌无效', async () => {
  await withAuth(async ({ auth }) => {
    await registerUser(auth, 'a@example.com', 'password123456');
    const s = await auth.login('a@example.com', 'password123456');
    const tampered = `${s.accessToken.slice(0, -1)}${s.accessToken.endsWith('A') ? 'B' : 'A'}`;
    await assert.rejects(() => auth.currentUser(tampered), expectAuthError('AUTHENTICATION_REQUIRED'));
  });
});

// ══════════════════════════════════════════════════
// ⑧ 邮箱归一
// ══════════════════════════════════════════════════

test('★ 邮箱大小写不产生两个账号', async () => {
  await withAuth(async ({ auth }) => {
    await registerUser(auth, 'Mixed@Example.COM', 'password123456');
    const s = await auth.login('mixed@example.com', 'password123456');
    assert.equal(s.user.email, 'mixed@example.com', '存归一后的小写');
  });
});

test('normalizeEmail 去空格并转小写', () => {
  assert.equal(normalizeEmail('  A@B.CoM  '), 'a@b.com');
});

// ══════════════════════════════════════════════════
// ⑨ 过期
// ══════════════════════════════════════════════════

test('★ 验证码过期后不能用', async () => {
  let current = Date.parse('2026-01-01T00:00:00Z');
  const root = await mkdtemp(join(tmpdir(), 'jlc-auth-exp-'));
  try {
    const auth = new AuthService({
      root,
      policy: { otpHmacSecret: 'x'.repeat(40) },
      now: () => current,
      sendCode: async (_e, code) => { capturedCode = code; },
    });
    await auth.requestRegistrationCode('a@example.com', '1.1.1.1');
    const code = capturedCode;
    assert.ok(code);

    current += 11 * 60_000; // 超过 10 分钟有效期
    await assert.rejects(() => auth.verifyRegistrationCode('a@example.com', code), expectAuthError('REGISTRATION_CODE_EXPIRED'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('★ 会话过期后不能用', async () => {
  let current = Date.parse('2026-01-01T00:00:00Z');
  const root = await mkdtemp(join(tmpdir(), 'jlc-auth-exp2-'));
  try {
    const auth = new AuthService({
      root,
      policy: { otpHmacSecret: 'x'.repeat(40) },
      now: () => current,
      sendCode: async (_e, code) => { capturedCode = code; },
    });
    await registerUser(auth, 'a@example.com', 'password123456');
    const s = await auth.login('a@example.com', 'password123456');

    current += 13 * 3600_000; // 超过 12 小时
    await assert.rejects(() => auth.currentUser(s.accessToken), expectAuthError('AUTHENTICATION_REQUIRED'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ══════════════════════════════════════════════════
// ⑩ 重发冷却
// ══════════════════════════════════════════════════

test('★ 重发有冷却，不能无限刷', async () => {
  await withAuth(async ({ auth }) => {
    await auth.requestRegistrationCode('a@example.com', '1.1.1.1');
    await assert.rejects(() => auth.requestRegistrationCode('a@example.com', '1.1.1.1'), expectAuthError('REGISTRATION_CODE_COOLDOWN'));
  });
});

// ══════════════════════════════════════════════════
// 校验
// ══════════════════════════════════════════════════

test('校验：邮箱格式、口令长度、生日、性别', async () => {
  await withAuth(async ({ auth }) => {
    await assert.rejects(() => auth.requestRegistrationCode('not-an-email', '1.1.1.1'), expectAuthError('VALIDATION_FAILED'));

    await auth.requestRegistrationCode('a@example.com', '1.1.1.1');
    const code = capturedCode;
    assert.ok(code);
    const { verificationToken } = await auth.verifyRegistrationCode('a@example.com', code);

    const base = {
      verificationToken,
      displayName: '老王',
      password: 'password123456',
      birthday: '1990-01-01',
      gender: 'male',
    };

    // 口令太短（<10）
    await assert.rejects(() => auth.register({ ...base, password: 'short' }), expectAuthError('INVALID_REGISTRATION_DETAILS'));
    // 生日格式
    await assert.rejects(() => auth.register({ ...base, birthday: '1990/01/01' }), expectAuthError('INVALID_REGISTRATION_DETAILS'));
    // 性别枚举
    await assert.rejects(() => auth.register({ ...base, gender: 'unknown' }), expectAuthError('INVALID_REGISTRATION_DETAILS'));
    // 昵称为空
    await assert.rejects(() => auth.register({ ...base, displayName: '   ' }), expectAuthError('INVALID_REGISTRATION_DETAILS'));
  });
});

// ══════════════════════════════════════════════════
// 响应形状（前端契约）
// ══════════════════════════════════════════════════

test('响应形状与前端 AuthUser / AuthSession 完全一致', async () => {
  await withAuth(async ({ auth }) => {
    await registerUser(auth, 'a@example.com', 'password123456', '老王');
    const s = await auth.login('a@example.com', 'password123456');

    assert.deepEqual(Object.keys(s).sort(), ['accessToken', 'expiresAt', 'user']);
    assert.deepEqual(
      Object.keys(s.user).sort(),
      ['avatarColor', 'department', 'displayName', 'email', 'id', 'jobTitle', 'role'],
    );
    // 对外暴露的是 actorId（字符串），不是数据库自增 id——
    // 因为会话成员 id 是 u-1 这种字符串，两者必须同一个 id 空间。
    assert.equal(typeof s.user.id, 'string');
    assert.equal(s.user.id, 'u-1', '第一个用户应是 u-1');
    assert.equal(s.user.role, 'MEMBER');
    assert.equal(s.user.department, AUTH_CONSTANTS.defaultDepartment);
    assert.equal(s.user.jobTitle, AUTH_CONSTANTS.defaultJobTitle);
    // expiresAt 必须是前端能 new Date() 的 ISO 字符串
    assert.ok(!Number.isNaN(Date.parse(s.expiresAt)));
  });
});

// ══════════════════════════════════════════════════
// 哈希与工具函数
// ══════════════════════════════════════════════════

test('口令哈希：同一口令两次结果不同（加盐），但都能验过', async () => {
  const a = await hashPassword('password123456');
  const b = await hashPassword('password123456');
  assert.notEqual(a, b, '加盐后应不同');
  assert.equal(await verifyPassword('password123456', a), true);
  assert.equal(await verifyPassword('password123456', b), true);
  assert.equal(await verifyPassword('wrongpassword', a), false);
});

test('口令哈希：损坏的哈希返回 false 而不是抛错', async () => {
  assert.equal(await verifyPassword('x', 'garbage'), false);
  assert.equal(await verifyPassword('x', ''), false);
  assert.equal(await verifyPassword('x', 'scrypt$bad'), false);
});

test('constantTimeEqual：相等/不等/长度不同都正确', () => {
  assert.equal(constantTimeEqual('abc', 'abc'), true);
  assert.equal(constantTimeEqual('abc', 'abd'), false);
  assert.equal(constantTimeEqual('abc', 'ab'), false);
  assert.equal(constantTimeEqual('', ''), true);
});

test('secureToken：32 字节随机，两次不同', () => {
  const a = secureToken();
  const b = secureToken();
  assert.notEqual(a, b);
  assert.ok(a.length >= 40, 'base64url 编码后应足够长');
});

test('toUserResponse 不泄漏 passwordHash', async () => {
  await withAuth(async ({ auth }) => {
    await registerUser(auth, 'a@example.com', 'password123456');
    const s = await auth.login('a@example.com', 'password123456');
    const json = JSON.stringify(s.user);
    assert.ok(!json.includes('scrypt'), '响应里不能出现哈希');
    assert.ok(!json.includes('password'), '响应里不能出现 password 字段');
  });
});

test('多个用户 id 自增且唯一', async () => {
  await withAuth(async ({ auth }) => {
    await registerUser(auth, 'a@example.com', 'password123456');
    await registerUser(auth, 'b@example.com', 'password123456');
    const s1 = await auth.login('a@example.com', 'password123456');
    const s2 = await auth.login('b@example.com', 'password123456');
    assert.notEqual(s1.user.id, s2.user.id);
  });
});

test('同一用户可有多会话，各自独立撤销', async () => {
  await withAuth(async ({ auth }) => {
    await registerUser(auth, 'a@example.com', 'password123456');
    const s1 = await auth.login('a@example.com', 'password123456');
    const s2 = await auth.login('a@example.com', 'password123456');

    await auth.logout(s1.accessToken);
    await assert.rejects(() => auth.currentUser(s1.accessToken), expectAuthError('AUTHENTICATION_REQUIRED'));
    // 另一个会话仍有效
    assert.equal((await auth.currentUser(s2.accessToken)).email, 'a@example.com');
  });
});

test('短 HMAC 密钥被替换成派生值（不静默用弱密钥，且重启后仍可校验）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'jlc-auth-hmac-'));
  try {
    const policy = { otpHmacSecret: 'short' };
    // 刻意不传 sendCode —— 这条测的就是**默认通道**（写 auth/last-code.txt）
    const a1 = new AuthService({ root, policy });
    await a1.requestRegistrationCode('a@example.com', '1.1.1.1');
    const code = await a1.peekLastCode();
    assert.ok(code, '默认通道会把验证码写进 auth/last-code.txt');

    // 用全新实例（模拟进程重启）校验同一个验证码 —— 派生密钥必须稳定
    const a2 = new AuthService({ root, policy });
    const r = await a2.verifyRegistrationCode('a@example.com', code);
    assert.ok(r.verificationToken.length > 0, '重启后仍能校验，说明派生密钥稳定');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
