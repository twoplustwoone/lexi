import { DateTime } from 'luxon';
import { describe, expect, it } from 'vitest';

import { describeRequest } from '../src/auth/diagnostics';
import { createSession, inspectSession } from '../src/auth/sessions';
import worker from '../src/index';
import { queryLogs } from '../src/notifications/logger';
import { createTestEnv } from './helpers';

type TestEnv = Awaited<ReturnType<typeof createTestEnv>>['env'];

const IPHONE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148';

function harness(env: TestEnv) {
  const pending: Promise<unknown>[] = [];
  const ctx = {
    props: {},
    waitUntil: (work: Promise<unknown>) => pending.push(work),
    passThroughOnException: () => {},
  } as unknown as ExecutionContext;

  return {
    async send(path: string, init: RequestInit = {}): Promise<Response> {
      const response = await worker.fetch(
        new Request(`http://localhost/api${path}`, init),
        env,
        ctx
      );
      await Promise.allSettled(pending.splice(0));
      return response;
    },
  };
}

function post(body: unknown, headers: Record<string, string> = {}): RequestInit {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  };
}

function sessionTokenFrom(response: Response): string | null {
  const match = /session=([^;]*)/.exec(response.headers.get('Set-Cookie') ?? '');
  return match && match[1] ? match[1] : null;
}

async function signedInUser(env: TestEnv) {
  await env.DB.prepare(
    'INSERT INTO users (id, timezone, is_anonymous, preferences_json, created_at) VALUES (?, ?, 0, ?, ?)'
  )
    .bind('user-1', 'UTC', '{}', DateTime.utc().toISO())
    .run();
  return createSession(env, 'user-1');
}

async function obtainKey(env: TestEnv, token: string): Promise<string> {
  const response = await harness(env).send(
    '/auth/restore-key',
    post({}, { cookie: `session=${token}` })
  );
  expect(response.status).toBe(200);
  return ((await response.json()) as { restore_key: string }).restore_key;
}

describe('session restore from a backup key', () => {
  it('trades the key for a working session cookie, and keeps working after a lost response', async () => {
    const { env, cleanup } = await createTestEnv();
    try {
      const session = await signedInUser(env);
      const key = await obtainKey(env, session.token);
      const app = harness(env);

      const lost = await app.send('/auth/restore', post({ restore_key: key }));
      expect(lost.status).toBe(200);
      const restored = await app.send('/auth/restore', post({ restore_key: key }));

      expect(restored.status).toBe(200);
      const token = sessionTokenFrom(restored);
      const me = await app.send('/me', { headers: { cookie: `session=${token}` } });
      expect(((await me.json()) as { is_authenticated: boolean }).is_authenticated).toBe(true);
      expect(await obtainKey(env, token as string)).toBe(key);
    } finally {
      await cleanup();
    }
  });

  it('refuses a key whose signature was altered', async () => {
    const { env, cleanup } = await createTestEnv();
    try {
      const session = await signedInUser(env);
      const key = await obtainKey(env, session.token);
      const forged = `${key.slice(0, -2)}${key.endsWith('AA') ? 'BB' : 'AA'}`;

      const response = await harness(env).send('/auth/restore', post({ restore_key: forged }));

      expect(response.status).toBe(401);
      expect(sessionTokenFrom(response)).toBeNull();
    } finally {
      await cleanup();
    }
  });

  it('refuses a key whose session has expired', async () => {
    const { env, cleanup } = await createTestEnv();
    try {
      const session = await signedInUser(env);
      const key = await obtainKey(env, session.token);
      await env.DB.prepare('UPDATE sessions SET expires_at = ? WHERE id = ?')
        .bind(DateTime.utc().minus({ minutes: 1 }).toISO(), session.id)
        .run();

      const response = await harness(env).send('/auth/restore', post({ restore_key: key }));

      expect(response.status).toBe(401);
      expect((await inspectSession(env, session.token)).outcome).toBe('expired');
    } finally {
      await cleanup();
    }
  });

  it('refuses a key after the reader signs out', async () => {
    const { env, cleanup } = await createTestEnv();
    try {
      const session = await signedInUser(env);
      const key = await obtainKey(env, session.token);
      const app = harness(env);
      await app.send('/auth/logout', post({}, { cookie: `session=${session.token}` }));

      const response = await app.send('/auth/restore', post({ restore_key: key }));

      expect(response.status).toBe(401);
    } finally {
      await cleanup();
    }
  });

  it('sign-out ends the session even after a stolen copy of the key was traded for a cookie', async () => {
    const { env, cleanup } = await createTestEnv();
    try {
      const session = await signedInUser(env);
      const key = await obtainKey(env, session.token);
      const app = harness(env);
      const stolen = await app.send('/auth/restore', post({ restore_key: key }));
      const thiefToken = sessionTokenFrom(stolen);

      await app.send(
        '/auth/logout',
        post({ restore_key: key }, { cookie: `session=${session.token}` })
      );

      const thief = await app.send('/me', { headers: { cookie: `session=${thiefToken}` } });
      expect(((await thief.json()) as { is_authenticated: boolean }).is_authenticated).toBe(false);
    } finally {
      await cleanup();
    }
  });

  it('refuses a restore posted as a form', async () => {
    const { env, cleanup } = await createTestEnv();
    try {
      const session = await signedInUser(env);
      const key = await obtainKey(env, session.token);

      const response = await harness(env).send('/auth/restore', {
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        body: JSON.stringify({ restore_key: key }),
      });

      expect(response.status).toBe(415);
      expect(sessionTokenFrom(response)).toBeNull();
    } finally {
      await cleanup();
    }
  });

  it('issues no key without a live session', async () => {
    const { env, cleanup } = await createTestEnv();
    try {
      const response = await harness(env).send('/auth/restore-key', post({}));
      expect(response.status).toBe(401);
    } finally {
      await cleanup();
    }
  });

  it('records each restore with the device’s own last-signed-in time', async () => {
    const { env, cleanup } = await createTestEnv();
    try {
      const session = await signedInUser(env);
      const key = await obtainKey(env, session.token);
      const app = harness(env);

      await app.send(
        '/auth/restore',
        post(
          { restore_key: key, last_authenticated_at: '2026-12-09T16:40:00.000Z' },
          { 'user-agent': IPHONE_UA, 'x-client-session': 'expected' }
        )
      );
      await app.send('/auth/restore', post({ restore_key: 'not-a-key' }));

      const records = await queryLogs(env, { category: 'auth' });
      const outcomes = records.map((r) => JSON.parse(r.metadata_json ?? '{}').outcome).sort();
      expect(outcomes).toEqual(['restore_refused_unknown_key', 'restored']);
      const restored = records
        .map((r) => JSON.parse(r.metadata_json ?? '{}'))
        .find((m) => m.outcome === 'restored');
      expect(restored).toMatchObject({
        sessionId: session.id,
        clientLastAuthenticatedAt: '2026-12-09T16:40:00.000Z',
        osVersion: '18.2',
      });
    } finally {
      await cleanup();
    }
  });
});

describe('startup without the session cookie', () => {
  async function startUp(env: TestEnv, cookie: string | null) {
    const headers: Record<string, string> = { 'x-client-session': 'expected' };
    if (cookie) headers.cookie = cookie;
    await harness(env).send('/identity/anonymous', post({ timezone: 'UTC' }, headers));
    return (await queryLogs(env, { category: 'auth' })).map((r) =>
      JSON.parse(r.metadata_json ?? '{}')
    );
  }

  it('records which cookies the device still had when it started', async () => {
    const { env, cleanup } = await createTestEnv();
    try {
      const records = await startUp(env, null);

      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        outcome: 'started_without_session_cookie',
        cookieNames: [],
      });
    } finally {
      await cleanup();
    }
  });

  it('records nothing when the session cookie arrived', async () => {
    const { env, cleanup } = await createTestEnv();
    try {
      const session = await signedInUser(env);
      expect(await startUp(env, `session=${session.token}`)).toHaveLength(0);
    } finally {
      await cleanup();
    }
  });
});

describe('describeRequest', () => {
  it('reads the OS version from an iPhone user agent', () => {
    const fingerprint = describeRequest(
      new Request('http://localhost/api/me', { headers: { 'user-agent': IPHONE_UA } })
    );
    expect(fingerprint.osVersion).toBe('18.2');
  });
});
