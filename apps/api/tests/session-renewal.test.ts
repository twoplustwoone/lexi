import { DateTime } from 'luxon';
import { describe, expect, it } from 'vitest';

import { createSession, inspectSession } from '../src/auth/sessions';
import worker from '../src/index';
import { createTestEnv } from './helpers';

type TestEnv = Awaited<ReturnType<typeof createTestEnv>>['env'];

function executionContext(): ExecutionContext {
  return {
    props: {},
    waitUntil: () => {},
    passThroughOnException: () => {},
  } as unknown as ExecutionContext;
}

async function createUser(env: TestEnv, id = 'user-1') {
  await env.DB.prepare(
    'INSERT INTO users (id, timezone, is_anonymous, preferences_json, created_at) VALUES (?, ?, 0, ?, ?)'
  )
    .bind(id, 'UTC', '{}', DateTime.utc().toISO())
    .run();
}

async function setExpiry(env: TestEnv, sessionId: string, expiresAt: DateTime) {
  await env.DB.prepare('UPDATE sessions SET expires_at = ? WHERE id = ?')
    .bind(expiresAt.toISO(), sessionId)
    .run();
}

async function openApp(env: TestEnv, token: string): Promise<Response> {
  return worker.fetch(
    new Request('http://localhost/api/me', { headers: { cookie: `session=${token}` } }),
    env,
    executionContext()
  );
}

function daysUntil(iso: string): number {
  return DateTime.fromISO(iso).diff(DateTime.utc(), 'days').days;
}

describe('sliding session renewal', () => {
  it('opening the app restarts the session term and refreshes the cookie', async () => {
    const { env, cleanup } = await createTestEnv();
    try {
      await createUser(env);
      const session = await createSession(env, 'user-1');
      await setExpiry(env, session.id, DateTime.utc().plus({ days: 2 }));

      const response = await openApp(env, session.token);

      expect(response.status).toBe(200);
      expect(((await response.json()) as { is_authenticated: boolean }).is_authenticated).toBe(
        true
      );
      const lookup = await inspectSession(env, session.token);
      expect(lookup.outcome).toBe('valid');
      if (lookup.outcome !== 'valid') return;
      expect(daysUntil(lookup.expiresAt)).toBeGreaterThan(29.9);
      const setCookie = response.headers.get('Set-Cookie') ?? '';
      expect(setCookie).toContain(`session=${session.token}`);
      expect(setCookie).not.toContain('Max-Age=0');
    } finally {
      await cleanup();
    }
  });

  it('does not rewrite a session that was renewed within the last day', async () => {
    const { env, cleanup } = await createTestEnv();
    try {
      await createUser(env);
      const session = await createSession(env, 'user-1');
      const recent = DateTime.utc().plus({ days: 29.5 });
      await setExpiry(env, session.id, recent);

      const response = await openApp(env, session.token);

      const lookup = await inspectSession(env, session.token);
      if (lookup.outcome !== 'valid') throw new Error(`expected valid, got ${lookup.outcome}`);
      expect(lookup.expiresAt).toBe(recent.toISO());
      expect(response.headers.get('Set-Cookie') ?? '').not.toContain('session=');
    } finally {
      await cleanup();
    }
  });

  it('never revives a session that already expired', async () => {
    const { env, cleanup } = await createTestEnv();
    try {
      await createUser(env);
      const session = await createSession(env, 'user-1');
      await setExpiry(env, session.id, DateTime.utc().minus({ hours: 1 }));

      const response = await openApp(env, session.token);

      expect(((await response.json()) as { is_authenticated: boolean }).is_authenticated).toBe(
        false
      );
      expect((await inspectSession(env, session.token)).outcome).toBe('expired');
    } finally {
      await cleanup();
    }
  });
});
