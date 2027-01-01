import { param } from '@prisma/orm-postgres/runtime';
import { db, type Queryable } from '@/lib/db';

const WINDOW_MS = 15 * 60 * 1000;

export const LOGIN_RATE_LIMITS = {
  source: { maxAttempts: 30, windowMs: WINDOW_MS },
  fallbackSource: { maxAttempts: 100, windowMs: 60 * 1000 },
  account: { maxAttempts: 5, windowMs: WINDOW_MS },
  confirmation: { maxAttempts: 5, windowMs: WINDOW_MS },
} as const;

type RateLimitClient = Pick<Queryable, 'query' | 'raw'>;

const timestamp = (value: Date) => param(value, { codecId: 'pg/timestamp-date@1' });

type RateLimitOptions = {
  maxAttempts: number;
  windowMs: number;
};

export type RateLimitResult =
  | { allowed: true }
  | { allowed: false; retryAfterMinutes: number };

type RateLimitReservationResult = RateLimitResult & { resetAt: Date };

export function sourceLoginRateLimitKey(clientIp: string, username: string): string {
  void username;
  return `login:source:${clientIp}`;
}

export function accountLoginRateLimitKey(username: string): string {
  return `login:account:${username}`;
}

export function passwordConfirmationRateLimitKey(userId: string): string {
  return `password-confirmation:${userId}`;
}

export async function consumeLoginRateLimitAttempt(
  clientIp: string,
  username: string,
  client: RateLimitClient = db
): Promise<RateLimitResult> {
  const sourceKey = sourceLoginRateLimitKey(clientIp, username);
  const sourceLimit = await consumeRateLimitAttempt(
    sourceKey,
    clientIp === 'direct' || clientIp === 'unknown'
      ? LOGIN_RATE_LIMITS.fallbackSource
      : LOGIN_RATE_LIMITS.source,
    client
  );
  if (!sourceLimit.allowed) {
    return sourceLimit;
  }

  const accountLimit = await consumeRateLimitAttempt(
    accountLoginRateLimitKey(username),
    LOGIN_RATE_LIMITS.account,
    client
  );
  if (!accountLimit.allowed) {
    await client.query(
      client.raw.sql`
        UPDATE "LoginRateLimit"
        SET "count" = GREATEST("count" - 1, 0)
        WHERE "key" = ${sourceKey} AND "resetAt" = ${timestamp(sourceLimit.resetAt)}
        RETURNING "key"
      `.returnsRow({ key: 'pg/text@1' }).build()
    );
  }

  return accountLimit;
}

export async function releaseLoginRateLimitAttempt(
  clientIp: string,
  username: string,
  client: RateLimitClient = db
): Promise<void> {
  await client.query(
    client.raw.sql`
      UPDATE "LoginRateLimit"
      SET "count" = GREATEST("count" - 1, 0)
      WHERE "key" IN (${sourceLoginRateLimitKey(clientIp, username)}, ${accountLoginRateLimitKey(username)})
      RETURNING "key"
    `.returnsRow({ key: 'pg/text@1' }).build()
  );
}

export async function consumeRateLimitAttempt(
  key: string,
  options: RateLimitOptions,
  client: RateLimitClient = db
): Promise<RateLimitReservationResult> {
  const now = new Date();
  const nextResetAt = new Date(now.getTime() + options.windowMs);
  const rows = await client.query(
    client.raw.sql`
      WITH expired AS (
        DELETE FROM "LoginRateLimit"
        WHERE "resetAt" <= ${timestamp(now)} AND "key" <> ${key}
      )
      INSERT INTO "LoginRateLimit" ("key", "count", "resetAt")
      VALUES (${key}, 1, ${timestamp(nextResetAt)})
      ON CONFLICT ("key") DO UPDATE SET
        "count" = CASE
          WHEN "LoginRateLimit"."resetAt" <= ${timestamp(now)} THEN 1
          ELSE "LoginRateLimit"."count" + 1
        END,
        "resetAt" = CASE
          WHEN "LoginRateLimit"."resetAt" <= ${timestamp(now)} THEN ${timestamp(nextResetAt)}
          ELSE "LoginRateLimit"."resetAt"
        END
      RETURNING "count", "resetAt"
    `.returnsRow({ count: 'pg/int4@1', resetAt: 'pg/timestamp-date@1' }).build()
  );
  const reservation = rows[0];
  if (!reservation) {
    throw new Error('Rate-limit reservation failed');
  }

  if (reservation.count <= options.maxAttempts) {
    return { allowed: true, resetAt: reservation.resetAt };
  }

  return {
    allowed: false,
    resetAt: reservation.resetAt,
    retryAfterMinutes: Math.max(
      1,
      Math.ceil((reservation.resetAt.getTime() - now.getTime()) / 60_000)
    ),
  };
}

export async function clearRateLimit(key: string): Promise<void> {
  await db.orm.public.LoginRateLimit.where({ key }).deleteFirst().catch(() => {});
}
