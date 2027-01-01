import * as argon2 from 'argon2';
import { db } from '@/lib/db';
import {
  consumeLoginRateLimitAttempt,
  releaseLoginRateLimitAttempt,
} from '@/lib/auth/login-rate-limit';
import {
  ARGON2_OPTIONS,
  passwordHashNeedsUpgrade,
  verifyAgainstDummyHash,
  verifyPasswordHash,
} from '@/lib/auth/password';
import { isPasswordRotationRequired } from '@/lib/auth/session';

export type LoginResult =
  | {
      status: 'authenticated';
      userId: string;
      role: 'Admin' | 'User';
      lastPasswordChange: Date;
      needsPasswordChange: boolean;
    }
  | { status: 'invalid' | 'busy' }
  | { status: 'limited'; retryAfterMinutes: number };

export async function authenticateLogin(
  clientIp: string,
  username: string,
  password: string
): Promise<LoginResult> {
  const rateLimit = await consumeLoginRateLimitAttempt(clientIp, username);
  if (!rateLimit.allowed) {
    return { status: 'limited', retryAfterMinutes: rateLimit.retryAfterMinutes };
  }

  const user = await db.orm.public.User.where({ username }).first();
  if (!user) {
    const dummyVerification = await verifyAgainstDummyHash(password);
    return { status: dummyVerification === 'busy' ? 'busy' : 'invalid' };
  }

  const passwordResult = await verifyPasswordHash(user.passwordHash, password);
  if (passwordResult === 'busy') return { status: 'busy' };
  if (passwordResult === 'invalid') return { status: 'invalid' };

  await releaseLoginRateLimitAttempt(clientIp, username);
  if (passwordHashNeedsUpgrade(user.passwordHash)) {
    // Re-hash at the current cost so this account's login time matches the
    // dummy hash. Matching the old hash keeps a concurrent password change.
    await db.orm.public.User.where({ id: user.id, passwordHash: user.passwordHash }).updateFirst({
      passwordHash: await argon2.hash(password, ARGON2_OPTIONS),
    });
  }
  await db.orm.public.User.where({ id: user.id }).updateFirst({ lastLogin: new Date() });
  return {
    status: 'authenticated',
    userId: user.id,
    role: user.role,
    lastPasswordChange: user.lastPasswordChange,
    needsPasswordChange: isPasswordRotationRequired(user.lastPasswordChange.toISOString()),
  };
}
