import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./storage', () => ({}));

class MemoryStorage {
  private values = new Map<string, string>();
  getItem(key: string) {
    return this.values.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.values.set(key, value);
  }
  removeItem(key: string) {
    this.values.delete(key);
  }
}

/** Stands in for the API and the browser's cookie jar, which the test can empty. */
class FakeServer {
  cookie: string | null = null;
  sessionAlive = false;
  restoreFails = false;
  restoreBodies: Array<Record<string, unknown>> = [];
  logoutBodies: Array<Record<string, unknown>> = [];
  readonly key = 'session-1.signature';

  dropCookie() {
    this.cookie = null;
  }

  fetch = async (url: string, init: RequestInit = {}): Promise<Response> => {
    const path = new URL(url, 'http://app.test').pathname.replace(/^\/api/, '');
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      });

    if (path === '/me') {
      return json({
        user_id: this.cookie ? 'user-1' : 'anon-1',
        is_authenticated: this.cookie !== null,
        is_anonymous: this.cookie === null,
        is_admin: false,
      });
    }
    if (path === '/auth/restore-key') {
      return this.cookie ? json({ restore_key: this.key }) : json({ error: 'Unauthorized' }, 401);
    }
    if (path === '/auth/restore') {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      this.restoreBodies.push(body);
      if (this.restoreFails) return json({ error: 'Internal server error' }, 500);
      if (!this.sessionAlive || body.restore_key !== this.key) {
        return json({ error: 'Unauthorized' }, 401);
      }
      this.cookie = 'restored';
      return json({ ok: true });
    }
    if (path === '/auth/logout') {
      this.logoutBodies.push(JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>);
      this.cookie = null;
      this.sessionAlive = false;
      return json({ ok: true });
    }
    throw new Error(`unexpected request ${path}`);
  };
}

let server: FakeServer;

beforeEach(() => {
  vi.resetModules();
  server = new FakeServer();
  vi.stubGlobal('localStorage', new MemoryStorage());
  vi.stubGlobal('window', { matchMedia: () => ({ matches: false }) });
  vi.stubGlobal('fetch', vi.fn(server.fetch));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function signedInDevice() {
  const api = await import('./api');
  const identity = await import('./identity');
  server.cookie = 'original';
  server.sessionAlive = true;
  identity.setSessionExpectation(true);
  expect((await api.fetchMe()).is_authenticated).toBe(true);
  return { api, identity };
}

describe('fetchMe with a backup key', () => {
  it('keeps the reader signed in when the cookie disappears', async () => {
    const { api, identity } = await signedInDevice();
    const lastSignedIn = identity.getLastAuthenticatedAt();
    expect(identity.getRestoreKey()).toBe(server.key);

    server.dropCookie();
    const me = await api.fetchMe();

    expect(me.is_authenticated).toBe(true);
    expect(identity.getRestoreKey()).toBe(server.key);
    expect(server.restoreBodies).toEqual([
      { restore_key: server.key, last_authenticated_at: lastSignedIn },
    ]);
  });

  it('drops a refused key and reports the reader signed out', async () => {
    const { api, identity } = await signedInDevice();
    server.dropCookie();
    server.sessionAlive = false;

    const me = await api.fetchMe();

    expect(me.is_authenticated).toBe(false);
    expect(identity.getRestoreKey()).toBeNull();
    expect(identity.getSessionExpectation()).toBe('none');
  });

  it('tries again on the next launch when the restore fails in transit', async () => {
    const { api, identity } = await signedInDevice();
    server.dropCookie();
    server.restoreFails = true;

    expect((await api.fetchMe()).is_authenticated).toBe(false);
    expect(identity.getSessionExpectation()).toBe('expected');
    expect(identity.getRestoreKey()).toBe(server.key);

    server.restoreFails = false;
    expect((await api.fetchMe()).is_authenticated).toBe(true);
  });

  it('sends the key with sign-out and does not restore afterwards', async () => {
    const { api, identity } = await signedInDevice();

    await api.logout();
    const me = await api.fetchMe();

    expect(server.logoutBodies).toEqual([{ restore_key: server.key }]);
    expect(me.is_authenticated).toBe(false);
    expect(identity.getRestoreKey()).toBeNull();
    expect(server.restoreBodies).toEqual([]);
  });
});
