import { DateTime } from 'luxon';

import { Env } from '../env';
import { base64UrlEncode } from '../utils/base64';
import { hmac } from '@noble/hashes/hmac';
import { sha256 } from '@noble/hashes/sha256';

import { hashToken, randomBytes, timingSafeEqual } from '../utils/crypto';

export interface SessionRecord {
  id: string;
  userId: string;
  expiresAt: string;
}

export async function createSession(
  env: Env,
  userId: string
): Promise<{ token: string } & SessionRecord> {
  const token = newToken();
  const tokenHash = hashToken(token, env.SESSION_SECRET);
  const now = DateTime.utc();
  const expiresAt = now.plus({ days: Number(env.SESSION_TTL_DAYS || '30') }).toISO();
  const sessionId = crypto.randomUUID();

  await env.DB.prepare(
    'INSERT INTO sessions (id, user_id, token_hash, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)'
  )
    .bind(sessionId, userId, tokenHash, now.toISO(), expiresAt, now.toISO())
    .run();

  return { token, id: sessionId, userId, expiresAt };
}

/**
 * What a session token turned out to be. `getSessionUserId` only needs to know
 * whether it may proceed, but diagnosing an unwanted sign-out needs the
 * difference between a session that expired and one that was never here — the
 * first is a TTL question, the second means the row was purged or
 * `SESSION_SECRET` changed underneath it.
 */
export type SessionLookup =
  | { outcome: 'no_token' }
  | { outcome: 'unknown_token' }
  | {
      outcome: 'expired';
      sessionId: string;
      userId: string;
      createdAt: string;
      expiresAt: string;
    }
  | { outcome: 'valid'; sessionId: string; userId: string; createdAt: string; expiresAt: string };

/**
 * How long an expired session is kept as evidence before the sweep removes it.
 *
 * Deleting on sight is what made the "logged out again" reports impossible to
 * chase: the row that would have said when the session was issued and how long
 * it lasted was gone by the time anyone came asking. Expired rows are inert —
 * the check in `inspectSession` rejects them either way — so they are held for
 * a fortnight instead, and `purgeExpiredSessions` clears them on the cron.
 */
export const EXPIRED_SESSION_RETENTION_DAYS = 14;

/** Read-only: reports what the token is without changing anything. */
export async function inspectSession(env: Env, token: string | null): Promise<SessionLookup> {
  if (!token) {
    return { outcome: 'no_token' };
  }
  const tokenHash = hashToken(token, env.SESSION_SECRET);
  const now = DateTime.utc().toISO();
  const result = await env.DB.prepare(
    'SELECT id, user_id, created_at, expires_at FROM sessions WHERE token_hash = ? LIMIT 1'
  )
    .bind(tokenHash)
    .first();
  if (!result) {
    return { outcome: 'unknown_token' };
  }
  const record = result as {
    id: string;
    user_id: string;
    created_at: string;
    expires_at: string;
  };
  const common = {
    sessionId: record.id,
    userId: record.user_id,
    createdAt: record.created_at,
    expiresAt: record.expires_at,
  };
  return record.expires_at <= now
    ? { outcome: 'expired', ...common }
    : { outcome: 'valid', ...common };
}

/**
 * A session expires after SESSION_TTL_DAYS without use, not that long after
 * sign-in. Renewing writes a row and a cookie, so a session already renewed
 * within the last day is left alone.
 */
const RENEWAL_INTERVAL_DAYS = 1;

/** Returns true when the session's term was restarted and its cookie must be re-sent. */
export async function renewSession(
  env: Env,
  sessionId: string,
  expiresAt: string
): Promise<boolean> {
  const ttlDays = Number(env.SESSION_TTL_DAYS || '30');
  const now = DateTime.utc();
  if (DateTime.fromISO(expiresAt) > now.plus({ days: ttlDays - RENEWAL_INTERVAL_DAYS })) {
    return false;
  }
  const result = await env.DB.prepare(
    'UPDATE sessions SET expires_at = ? WHERE id = ? AND expires_at > ?'
  )
    .bind(now.plus({ days: ttlDays }).toISO(), sessionId, now.toISO())
    .run();
  return (result.meta?.changes ?? 0) > 0;
}

function newToken(): string {
  return base64UrlEncode(randomBytes(32));
}

function restoreSignature(env: Env, sessionId: string): Uint8Array {
  return hmac(sha256, env.SESSION_SECRET, `restore:${sessionId}`);
}

/**
 * The session's backup key: its id and a signature over it. The same session
 * always yields the same key, so asking twice, from two tabs, or after a lost
 * response cannot leave the device holding a key the server no longer honours.
 * It dies with the session row.
 */
export function restoreKeyFor(env: Env, sessionId: string): string {
  return `${sessionId}.${base64UrlEncode(restoreSignature(env, sessionId))}`;
}

/** The session id a backup key names, or null when its signature does not check out. */
export function sessionIdFromRestoreKey(env: Env, restoreKey: string): string | null {
  const [sessionId, signature, extra] = restoreKey.split('.');
  if (!sessionId || !signature || extra !== undefined) {
    return null;
  }
  const expected = new TextEncoder().encode(base64UrlEncode(restoreSignature(env, sessionId)));
  return timingSafeEqual(expected, new TextEncoder().encode(signature)) ? sessionId : null;
}

export type RestoreResult =
  | { outcome: 'unknown_key' }
  | { outcome: 'expired'; sessionId: string; userId: string }
  | {
      outcome: 'restored';
      token: string;
      sessionId: string;
      userId: string;
      createdAt: string;
      lastSeenAt: string | null;
    };

/**
 * Mints a new cookie token for the session the backup key names, and restarts
 * its term. The old token stops working, since only its hash was ever stored.
 */
export async function restoreSession(env: Env, restoreKey: string): Promise<RestoreResult> {
  const sessionId = sessionIdFromRestoreKey(env, restoreKey);
  if (!sessionId) {
    return { outcome: 'unknown_key' };
  }
  const row = (await env.DB.prepare(
    'SELECT user_id, created_at, expires_at, last_seen_at FROM sessions WHERE id = ? LIMIT 1'
  )
    .bind(sessionId)
    .first()) as {
    user_id: string;
    created_at: string;
    expires_at: string;
    last_seen_at: string | null;
  } | null;
  if (!row) {
    return { outcome: 'unknown_key' };
  }
  const now = DateTime.utc();
  if (row.expires_at <= now.toISO()) {
    return { outcome: 'expired', sessionId, userId: row.user_id };
  }

  const token = newToken();
  const ttlDays = Number(env.SESSION_TTL_DAYS || '30');
  await env.DB.prepare('UPDATE sessions SET token_hash = ?, expires_at = ? WHERE id = ?')
    .bind(hashToken(token, env.SESSION_SECRET), now.plus({ days: ttlDays }).toISO(), sessionId)
    .run();
  return {
    outcome: 'restored',
    token,
    sessionId,
    userId: row.user_id,
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
  };
}

export async function getSessionUserId(env: Env, token: string | null): Promise<string | null> {
  const lookup = await inspectSession(env, token);
  return lookup.outcome === 'valid' ? lookup.userId : null;
}

/**
 * Remove sessions that expired longer ago than the evidence window.
 *
 * This has to be a sweep rather than something a read triggers: a request can
 * only purge the session whose token it carries, so any reader who simply
 * stops coming back leaves a row nothing will ever collect.
 */
export async function purgeExpiredSessions(env: Env): Promise<number> {
  const cutoff = DateTime.utc().minus({ days: EXPIRED_SESSION_RETENTION_DAYS }).toISO();
  const result = await env.DB.prepare('DELETE FROM sessions WHERE expires_at <= ?')
    .bind(cutoff)
    .run();
  return result.meta?.changes ?? 0;
}

/**
 * Note when a session was last presented.
 *
 * Called on a sampled basis rather than on every request — the question it
 * answers is "did this session go quiet for days", so hours of resolution are
 * ample and a write per app open is not.
 */
export async function touchSession(
  env: Env,
  sessionId: string,
  at = DateTime.utc()
): Promise<void> {
  await env.DB.prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ?')
    .bind(at.toISO(), sessionId)
    .run();
}

export interface QuietSession {
  sessionId: string;
  userId: string;
  lastSeenAt: string;
  expiresAt: string;
  daysLeftWhenLastSeen: number;
}

/**
 * Sessions that stopped being presented while they still had time to run.
 *
 * This is the only trace storage eviction leaves — it takes the cookie and the
 * client's own flag together, so the request after it is a stranger's in every
 * respect and no single record can witness it. It is equally what a reader who
 * stopped opening the app looks like, which is why it is reported as an
 * inference and never as a cause.
 *
 * A session that simply ran out is excluded by the second condition: it was
 * being used up until its expiry, so it had no life left when last seen. That
 * is an expiry, and an expiry is witnessed directly.
 */
export async function findQuietSessions(
  env: Env,
  options: { quietDays: number; windowDays: number; limit?: number }
): Promise<QuietSession[]> {
  const now = DateTime.utc();
  const quietBefore = now.minus({ days: options.quietDays }).toISO();
  const windowStart = now.minus({ days: options.windowDays }).toISO();

  const result = await env.DB.prepare(
    `SELECT id, user_id, expires_at, last_seen_at
       FROM sessions
      WHERE last_seen_at IS NOT NULL
        AND last_seen_at <= ?
        AND last_seen_at >= ?
      ORDER BY last_seen_at DESC
      LIMIT ?`
  )
    .bind(quietBefore, windowStart, options.limit ?? 200)
    .all();

  const rows = (result.results ?? []) as unknown as Array<{
    id: string;
    user_id: string;
    expires_at: string;
    last_seen_at: string;
  }>;

  const quietMs = options.quietDays * 24 * 60 * 60 * 1000;
  const quiet: QuietSession[] = [];

  for (const row of rows) {
    const lastSeen = Date.parse(row.last_seen_at);
    const expires = Date.parse(row.expires_at);
    if (!Number.isFinite(lastSeen) || !Number.isFinite(expires)) continue;

    const lifeLeft = expires - lastSeen;
    if (lifeLeft < quietMs) continue;

    quiet.push({
      sessionId: row.id,
      userId: row.user_id,
      lastSeenAt: row.last_seen_at,
      expiresAt: row.expires_at,
      daysLeftWhenLastSeen: Math.round(lifeLeft / (24 * 60 * 60 * 1000)),
    });
  }

  return quiet;
}

/**
 * Ends the session the cookie names and the one the backup key names. Usually
 * they are the same row. They differ when someone else traded a copy of the
 * key for a cookie, which re-minted the token, and the key is then the only
 * way this device can still reach the session to end it.
 */
export async function clearSession(
  env: Env,
  token: string | null,
  restoreKey: string | null = null
): Promise<void> {
  if (token) {
    const tokenHash = hashToken(token, env.SESSION_SECRET);
    await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(tokenHash).run();
  }
  const sessionId = restoreKey ? sessionIdFromRestoreKey(env, restoreKey) : null;
  if (sessionId) {
    await env.DB.prepare('DELETE FROM sessions WHERE id = ?').bind(sessionId).run();
  }
}

export function buildSessionCookie(
  env: Env,
  token: string,
  options: { clear?: boolean } = {}
): string {
  const secure = env.COOKIE_SECURE === 'true';
  const sameSite = env.SESSION_COOKIE_SAMESITE || 'Lax';
  /**
   * The cookie deliberately outlives the session it carries.
   *
   * Given the same lifetime, the browser drops the cookie at the very moment
   * the row expires, so the next request arrives with nothing and a genuine
   * expiry is indistinguishable from a cookie that was never sent. Carrying
   * the dead token for the evidence window means the expired row can still be
   * found and can say how long it actually lasted. It grants nothing in the
   * meantime: `inspectSession` rejects it on `expires_at`, which is unchanged.
   */
  const ttlDays = Number(env.SESSION_TTL_DAYS || '30');
  const maxAge = options.clear ? 0 : (ttlDays + EXPIRED_SESSION_RETENTION_DAYS) * 24 * 60 * 60;

  return [
    `session=${options.clear ? '' : token}`,
    'Path=/',
    'HttpOnly',
    `SameSite=${sameSite}`,
    secure ? 'Secure' : null,
    `Max-Age=${maxAge}`,
  ]
    .filter(Boolean)
    .join('; ');
}

export function buildAnonCookie(
  env: Env,
  anonId: string,
  options: { clear?: boolean } = {}
): string {
  const secure = env.COOKIE_SECURE === 'true';
  const sameSite = env.SESSION_COOKIE_SAMESITE || 'Lax';
  const ttlDays = Number(env.ANON_TTL_DAYS || env.SESSION_TTL_DAYS || '30');
  const maxAge = options.clear ? 0 : ttlDays * 24 * 60 * 60;

  return [
    `anon_id=${options.clear ? '' : anonId}`,
    'Path=/',
    'HttpOnly',
    `SameSite=${sameSite}`,
    secure ? 'Secure' : null,
    `Max-Age=${maxAge}`,
  ]
    .filter(Boolean)
    .join('; ');
}

export function parseCookies(header: string | null): Record<string, string> {
  if (!header) {
    return {};
  }
  return header.split(';').reduce(
    (acc, part) => {
      const [key, ...value] = part.trim().split('=');
      if (!key) {
        return acc;
      }
      acc[key] = value.join('=');
      return acc;
    },
    {} as Record<string, string>
  );
}
