import {
  eventSchema,
  type WordCard,
  type WordPoolEntry,
  type WordPoolHealth,
  type WordDetailsStatus,
  type WordDifficulty,
  type WordReviewStatus,
  type WordSelectionFallbackReason,
} from '@lexi/shared';

import {
  HistoryEntry,
  SettingsState,
  addOutboxEvent,
  getHistory,
  getSettings,
  saveHistory,
  saveSettings,
} from './storage';
import {
  getAnonymousId,
  getDisplayMode,
  getLastAuthenticatedAt,
  getRestoreKey,
  getSessionExpectation,
  getTimeZone,
  setAnonymousId,
  setLastAuthenticatedAt,
  setRestoreKey,
  setSessionExpectation,
} from './identity';

const API_BASE = import.meta.env.VITE_API_BASE_URL || '/api';

/**
 * Legacy word format (for backward compatibility with history)
 */
export interface LegacyWordData {
  id: number;
  word: string;
  definition: string;
  etymology: string;
  pronunciation: string;
  examples: string[];
}

/**
 * New daily word response from /api/word/today
 */
export interface DailyWordPayload {
  day: string;
  word: string;
  wordPoolId: number;
  detailsStatus: WordDetailsStatus;
  details: WordCard | null;
  selection?: {
    requestedDifficulty: WordDifficulty | null;
    effectiveDifficulty: WordDifficulty | null;
    usedFallback: boolean;
    fallbackReason: WordSelectionFallbackReason | null;
  };
}

/**
 * Legacy word payload (for backward compatibility)
 * @deprecated Use DailyWordPayload instead
 */
export interface WordPayload {
  date: string;
  word: LegacyWordData;
}

export interface AuthMethodsResponse {
  account_exists: boolean;
  methods: {
    password: boolean;
    email_code: boolean;
    google: boolean;
  };
}

export async function apiFetch<T>(path: string, options: RequestInit = {}): Promise<T> {
  const headers = new Headers(options.headers || {});
  headers.set('Content-Type', 'application/json');
  headers.set('X-Timezone', getTimeZone());
  // Diagnostics for unwanted sign-outs. The server cannot see whether this
  // device thought it was signed in, or whether it is running installed, and
  // both are needed to tell a dropped cookie from cleared storage.
  headers.set('X-Client-Session', getSessionExpectation());
  headers.set('X-Client-Display', getDisplayMode());

  const response = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers,
    credentials: 'include',
  });

  if (!response.ok) {
    const contentType = response.headers.get('content-type') || '';
    if (contentType.includes('application/json')) {
      try {
        const payload = (await response.json()) as { error?: string };
        if (payload?.error) {
          throw new Error(payload.error);
        }
      } catch (error) {
        if (error instanceof Error) {
          throw error;
        }
      }
    }
    const message = await response.text();
    throw new Error(message || 'Request failed');
  }
  return response.json() as Promise<T>;
}

export async function registerAnonymousIdentity(): Promise<void> {
  const timezone = getTimeZone();
  const register = async (id?: string) =>
    apiFetch<{ ok: boolean; user_id: string; merged_into_user_id?: string | null }>(
      '/identity/anonymous',
      {
        method: 'POST',
        body: JSON.stringify(id ? { id, timezone } : { timezone }),
      }
    );

  try {
    const response = await register();
    if (response?.user_id && response.user_id !== getAnonymousId()) {
      setAnonymousId(response.user_id);
    }
  } catch (error) {
    if (error instanceof Error && error.message === 'User already exists') {
      const anonId = crypto.randomUUID();
      setAnonymousId(anonId);
      const response = await register(anonId);
      if (response?.user_id && response.user_id !== anonId) {
        setAnonymousId(response.user_id);
      }
      return;
    }
    throw error;
  }
}

export async function resetAnonymousIdentity(): Promise<void> {
  const anonId = crypto.randomUUID();
  setAnonymousId(anonId);
  const response = await apiFetch<{ ok: boolean; user_id: string }>('/identity/anonymous', {
    method: 'POST',
    body: JSON.stringify({ id: anonId, timezone: getTimeZone() }),
  });
  if (response?.user_id && response.user_id !== anonId) {
    setAnonymousId(response.user_id);
  }
}

interface MeResponse {
  user_id: string | null;
  is_authenticated: boolean;
  is_anonymous: boolean;
  is_admin: boolean;
}

/**
 * Trades the backup key for a new session cookie. Only the server's refusal
 * drops the key; any other failure leaves it, and the device's claim to a
 * session, for the next launch to try again.
 */
async function restoreSessionFromBackup(
  restoreKey: string
): Promise<'restored' | 'refused' | 'failed'> {
  try {
    const response = await fetch(`${API_BASE}/auth/restore`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Client-Session': getSessionExpectation(),
        'X-Client-Display': getDisplayMode(),
      },
      credentials: 'include',
      body: JSON.stringify({
        restore_key: restoreKey,
        last_authenticated_at: getLastAuthenticatedAt(),
      }),
    });
    if (response.status === 401) {
      setRestoreKey(null);
      return 'refused';
    }
    return response.ok ? 'restored' : 'failed';
  } catch {
    return 'failed';
  }
}

async function ensureRestoreKey(): Promise<void> {
  if (getRestoreKey()) return;
  const payload = await apiFetch<{ restore_key: string }>('/auth/restore-key', {
    method: 'POST',
  });
  setRestoreKey(payload.restore_key);
}

/**
 * Restoring re-mints the session token, so two tabs restoring at once can
 * leave the browser holding the token the other one replaced. One tab at a
 * time asks; the next one finds the cookie the first restored.
 */
export async function fetchMe(): Promise<MeResponse> {
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
  return locks ? await locks.request('lexi-session', askWhoIAm) : askWhoIAm();
}

async function askWhoIAm(): Promise<MeResponse> {
  let me = await apiFetch<MeResponse>('/me');
  const restoreKey = getRestoreKey();
  let retryRestoreLater = false;
  if (!me.is_authenticated && getSessionExpectation() === 'expected' && restoreKey) {
    const outcome = await restoreSessionFromBackup(restoreKey);
    if (outcome === 'restored') {
      me = await apiFetch<MeResponse>('/me');
    }
    retryRestoreLater = outcome === 'failed';
  }
  if (me.is_authenticated) {
    setLastAuthenticatedAt(new Date().toISOString());
    await ensureRestoreKey().catch(() => {});
  }
  // Kept in step with the server on every ask, in both directions.
  //
  // Setting it here as well as at sign-in means a device that was already
  // signed in before this shipped still gets flagged, so its next sign-out is
  // legible. Clearing it is what makes a loss count once: the flag says "I
  // believe I have a session", and the server has just said otherwise, so
  // every later app open would otherwise report the same loss again — enough
  // repeats from one reader to outweigh everyone else and pick the verdict.
  if (!retryRestoreLater) {
    setSessionExpectation(me.is_authenticated);
  }
  return me;
}

export async function fetchTodayWord(): Promise<DailyWordPayload> {
  return apiFetch<DailyWordPayload>('/word/today');
}

/**
 * Today's word, registering an anonymous identity only if the request is
 * actually rejected.
 *
 * Registration used to run first, unconditionally, which cost every returning
 * reader a full round-trip before the word was even requested — they already
 * hold the cookie that identifies them. Only a genuinely first-ever visit
 * needs the handshake, so pay for it only when the server says so.
 */
export async function fetchTodayWordWithIdentity(): Promise<DailyWordPayload> {
  try {
    return await fetchTodayWord();
  } catch {
    await registerAnonymousIdentity();
    return fetchTodayWord();
  }
}

export async function fetchHistory(): Promise<HistoryEntry[]> {
  const response = await apiFetch<{ history: HistoryEntry[] }>('/history');
  return response.history;
}

export async function markWordViewed(wordId: number): Promise<void> {
  await apiFetch('/word/view', { method: 'POST', body: JSON.stringify({ word_id: wordId }) });
}

export async function fetchSettingsRemote(): Promise<SettingsState> {
  return apiFetch<SettingsState>('/settings');
}

export async function updateSettingsRemote(payload: {
  enabled: boolean;
  delivery_time: string;
  timezone: string;
  word_filters?: {
    difficulty: WordDifficulty;
  };
}): Promise<void> {
  await apiFetch('/settings', { method: 'PUT', body: JSON.stringify(payload) });
}

export async function fetchVapidKey(): Promise<string> {
  const response = await apiFetch<{ publicKey: string }>('/notifications/vapid');
  return response.publicKey;
}

export async function subscribePush(subscription: PushSubscriptionJSON): Promise<void> {
  await apiFetch('/notifications/subscribe', {
    method: 'POST',
    body: JSON.stringify(subscription),
  });
}

export async function unsubscribePush(endpoint: string): Promise<void> {
  await apiFetch('/notifications/unsubscribe', {
    method: 'POST',
    body: JSON.stringify({ endpoint }),
  });
}

export async function syncHistoryCache(): Promise<void> {
  try {
    const history = await fetchHistory();
    await saveHistory(history);
  } catch {
    const cached = await getHistory();
    if (!cached.length) {
      throw new Error('No cached history');
    }
  }
}

export async function syncSettingsCache(): Promise<SettingsState> {
  try {
    const settings = await fetchSettingsRemote();
    await saveSettings(settings);
    return settings;
  } catch {
    const cached = await getSettings();
    if (!cached) {
      throw new Error('No cached settings');
    }
    return cached;
  }
}

export async function trackEvent(event: {
  event_name: string;
  timestamp: string;
  user_id: string;
  client: 'web' | 'pwa';
  metadata?: Record<string, string | number | boolean>;
}): Promise<void> {
  const parsed = eventSchema.parse(event);
  try {
    await apiFetch('/events', { method: 'POST', body: JSON.stringify(parsed) });
  } catch {
    await addOutboxEvent(parsed as unknown as Record<string, unknown>);
    if ('serviceWorker' in navigator && 'SyncManager' in window) {
      const registration = await navigator.serviceWorker.ready;
      const syncManager = (
        registration as ServiceWorkerRegistration & {
          sync?: { register: (tag: string) => Promise<void> };
        }
      ).sync;
      if (syncManager) {
        await syncManager.register('analytics-sync');
      }
    }
  }
}

export function getClientType(): 'web' | 'pwa' {
  type StandaloneNavigator = Navigator & { standalone?: boolean };
  const isStandalone =
    window.matchMedia('(display-mode: standalone)').matches ||
    (navigator as StandaloneNavigator).standalone === true;
  return isStandalone ? 'pwa' : 'web';
}

/** A new session replaces the old one, so its backup key is dropped and fetchMe issues another. */
function markSignedIn(): void {
  setSessionExpectation(true);
  setRestoreKey(null);
}

export async function signUpEmailPassword(email: string, password: string): Promise<void> {
  await apiFetch('/auth/signup', { method: 'POST', body: JSON.stringify({ email, password }) });
  markSignedIn();
}

export async function loginEmailPassword(identifier: string, password: string): Promise<void> {
  await apiFetch('/auth/login', {
    method: 'POST',
    body: JSON.stringify({ identifier, password }),
  });
  markSignedIn();
}

export async function getAuthMethods(email: string): Promise<AuthMethodsResponse> {
  return apiFetch<AuthMethodsResponse>('/auth/methods', {
    method: 'POST',
    body: JSON.stringify({ email }),
  });
}

export async function requestEmailCode(email: string): Promise<void> {
  await apiFetch('/auth/email/code/request', { method: 'POST', body: JSON.stringify({ email }) });
}

export async function verifyEmailCode(email: string, code: string): Promise<void> {
  await apiFetch('/auth/email/code/verify', {
    method: 'POST',
    body: JSON.stringify({ email, code }),
  });
  markSignedIn();
}

export async function loginWithGoogle(idToken: string): Promise<void> {
  await apiFetch('/auth/google', { method: 'POST', body: JSON.stringify({ id_token: idToken }) });
  markSignedIn();
}

export async function logout(): Promise<void> {
  await apiFetch('/auth/logout', {
    method: 'POST',
    body: JSON.stringify({ restore_key: getRestoreKey() }),
  });
  setRestoreKey(null);
  // Cleared last: from here on, a missing session is expected rather than a fault.
  setSessionExpectation(false);
}

export interface AdminNotifyResult {
  userId: string;
  endpointDomain: string;
  status: number;
  ok: boolean;
  body?: string;
  error?: string;
}

export type AdminNotifyTarget = 'self' | 'all' | 'admins' | 'enabled' | 'custom';

export interface AdminNotifyTargetSummary {
  mode: AdminNotifyTarget;
  userCount: number;
  subscriptionCount: number;
}

export interface AdminNotifyResponse {
  ok: boolean;
  results: AdminNotifyResult[];
  target?: AdminNotifyTargetSummary;
  missingUserIds?: string[];
  vapidSubject?: string;
}

export interface AdminNotifyRequest {
  title: string;
  body?: string;
  target: AdminNotifyTarget;
  userIds?: string[];
  includePayload?: boolean;
}

export async function sendAdminNotification(
  payload: AdminNotifyRequest
): Promise<AdminNotifyResponse> {
  return apiFetch('/admin/notify', { method: 'POST', body: JSON.stringify(payload) });
}

export interface AdminUser {
  id: string;
  username: string | null;
  email: string | null;
  isAnonymous: boolean;
  isAdmin: boolean;
  createdAt: string;
  /** Most recent user_words.viewed_at, or null if they have never opened one. */
  lastReadAt: string | null;
  authProviders: AdminAuthProvider[];
}

export interface AdminAuthProvider {
  provider: string;
  email: string | null;
  createdAt: string;
}

export interface AdminUsersResponse {
  users: AdminUser[];
  nextCursor: string | null;
}

export async function fetchAdminUsers(
  cursor?: string,
  limit?: number
): Promise<AdminUsersResponse> {
  const params = new URLSearchParams();
  if (cursor) {
    params.set('cursor', cursor);
  }
  if (limit) {
    params.set('limit', String(limit));
  }
  const query = params.toString();
  return apiFetch<AdminUsersResponse>(`/admin/users${query ? `?${query}` : ''}`);
}

export async function setUserAdmin(userId: string, isAdmin: boolean): Promise<void> {
  await apiFetch(`/admin/users/${userId}/admin`, {
    method: 'PUT',
    body: JSON.stringify({ isAdmin }),
  });
}

// Admin Dashboard Stats Types
export interface AdminStats {
  users: {
    total: number;
    anonymous: number;
    authenticated: number;
    admins: number;
    byAuthMethod: {
      password: number;
      google: number;
      emailCode: number;
    };
  };
  engagement: {
    totalWordsDelivered: number;
    totalWordsViewed: number;
    viewRate: number;
  };
  notifications: {
    enabledCount: number;
    disabledCount: number;
    pushSubscriptions: number;
  };
}

export interface AdminTimelineStats {
  userGrowth: Array<{ date: string; total: number; authenticated: number }>;
  wordsDelivered: Array<{ date: string; delivered: number; viewed: number }>;
  accountCreations: Array<{ date: string; password: number; google: number; emailCode: number }>;
}

export interface AdminEventStats {
  eventCounts: Record<string, number>;
  clientBreakdown: { web: number; pwa: number };
  recentEvents: Array<{
    event_name: string;
    timestamp: string;
    user_id: string;
    client: string;
  }>;
}

export async function fetchAdminStats(): Promise<AdminStats> {
  return apiFetch<AdminStats>('/admin/stats');
}

export async function fetchAdminTimelineStats(period: string = '7d'): Promise<AdminTimelineStats> {
  return apiFetch<AdminTimelineStats>(`/admin/stats/timeline?period=${period}`);
}

export async function fetchAdminEventStats(period: string = '7d'): Promise<AdminEventStats> {
  return apiFetch<AdminEventStats>(`/admin/stats/activity?period=${period}`);
}

export type AdminLogLevel = 'info' | 'warn' | 'error';
export type AdminLogCategory = 'cron' | 'push' | 'subscription' | 'vapid' | 'rate_limit' | 'auth';

export interface AdminLogEntry {
  id: string;
  timestamp: string;
  level: AdminLogLevel;
  category: AdminLogCategory;
  user_id: string | null;
  message: string;
  metadata: Record<string, unknown> | null;
  created_at: string;
}

/**
 * Delivery and subscription outcomes. Overview's "did anything break?" reads
 * the error and warn rows; the info rows are the routine count.
 */
export async function fetchAdminLogs(
  options: {
    level?: AdminLogLevel;
    category?: AdminLogCategory;
    limit?: number;
    offset?: number;
  } = {}
): Promise<{ logs: AdminLogEntry[] }> {
  const params = new URLSearchParams();
  if (options.level) params.set('level', options.level);
  if (options.category) params.set('category', options.category);
  if (options.limit) params.set('limit', String(options.limit));
  if (options.offset) params.set('offset', String(options.offset));
  const query = params.toString();
  return apiFetch<{ logs: AdminLogEntry[] }>(`/admin/logs${query ? `?${query}` : ''}`);
}

export interface SessionLossRecord {
  id: string;
  timestamp: string;
  user_id: string | null;
  metadata: Record<string, unknown> | null;
}

export interface QuietSessionRecord {
  sessionId: string;
  userId: string;
  lastSeenAt: string;
  expiresAt: string;
  daysLeftWhenLastSeen: number;
}

export interface SessionDiagnosticsResponse {
  since: string;
  days: number;
  quietDays: number;
  losses: SessionLossRecord[];
  quiet: QuietSessionRecord[];
}

/**
 * The Sessions screen's whole payload, summarised by the API.
 *
 * Deliberately not assembled from `fetchAdminLogs` here: aggregating in the
 * browser meant paging thousands of routine rows onto a phone, and a row cap
 * between the screen and the window it claims to show is a cap that silently
 * drops the losses being looked for.
 */
export async function fetchSessionDiagnostics(days: number): Promise<SessionDiagnosticsResponse> {
  return apiFetch<SessionDiagnosticsResponse>(`/admin/session-diagnostics?days=${days}`);
}

const LOG_PAGE_SIZE = 500;
/** Ten pages is far more than a week of logs at this scale, and bounds a runaway. */
const LOG_PAGE_LIMIT = 10;

/**
 * Every log back to `sinceIso`, not just the newest page.
 *
 * Overview asks whether anything broke in the last seven days. A single capped
 * request cannot answer that: a failure early in the window is displaced by
 * newer routine rows, and the figure would report all-clear over a real
 * failure. Logs come back newest-first, so page until one falls outside the
 * window.
 */
export async function fetchAdminLogsSince(
  sinceIso: string,
  options: { level?: AdminLogLevel; category?: AdminLogCategory } = {}
): Promise<AdminLogEntry[]> {
  const collected: AdminLogEntry[] = [];
  for (let page = 0; page < LOG_PAGE_LIMIT; page += 1) {
    const { logs } = await fetchAdminLogs({
      ...options,
      limit: LOG_PAGE_SIZE,
      offset: page * LOG_PAGE_SIZE,
    });
    if (logs.length === 0) break;

    const inWindow = logs.filter((entry) => entry.timestamp >= sinceIso);
    collected.push(...inWindow);

    // The page ran past the cutoff, or the table is exhausted.
    if (inWindow.length < logs.length || logs.length < LOG_PAGE_SIZE) break;
  }
  return collected;
}

// Admin Word Management Types
export interface AdminWord {
  id: number;
  word: string;
  definition: string;
  etymology: string;
  pronunciation: string;
  examples: string[];
  created_at: string;
}

export interface WordInput {
  word: string;
  definition: string;
  etymology?: string;
  pronunciation?: string;
  examples?: string[];
}

export interface AdminWordsResponse {
  words: AdminWord[];
  total: number;
  limit: number;
  offset: number;
}

export type { WordPoolHealth } from '@lexi/shared';

export interface BulkCreateResult {
  created: number;
  errors: Array<{ index: number; error: string }>;
}

export async function fetchAdminWords(
  options: {
    limit?: number;
    offset?: number;
    search?: string;
  } = {}
): Promise<AdminWordsResponse> {
  const params = new URLSearchParams();
  if (options.limit) params.set('limit', String(options.limit));
  if (options.offset) params.set('offset', String(options.offset));
  if (options.search) params.set('search', options.search);
  const query = params.toString();
  return apiFetch<AdminWordsResponse>(`/admin/words${query ? `?${query}` : ''}`);
}

export async function createAdminWord(input: WordInput): Promise<{ word: AdminWord }> {
  return apiFetch<{ word: AdminWord }>('/admin/words', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function updateAdminWord(
  id: number,
  input: Partial<WordInput>
): Promise<{ word: AdminWord }> {
  return apiFetch<{ word: AdminWord }>(`/admin/words/${id}`, {
    method: 'PUT',
    body: JSON.stringify(input),
  });
}

export async function deleteAdminWord(id: number): Promise<{ ok: boolean }> {
  return apiFetch<{ ok: boolean }>(`/admin/words/${id}`, {
    method: 'DELETE',
  });
}

export async function bulkCreateAdminWords(words: WordInput[]): Promise<BulkCreateResult> {
  return apiFetch<BulkCreateResult>('/admin/words/bulk', {
    method: 'POST',
    body: JSON.stringify({ words }),
  });
}

export async function fetchWordPoolHealth(): Promise<WordPoolHealth> {
  return apiFetch<WordPoolHealth>('/admin/word-pool/health');
}

export type {
  WordCard,
  WordDetailsStatus,
  WordDifficulty,
  WordPoolEntry,
  WordReviewStatus,
} from '@lexi/shared';

export interface WordPoolResponse {
  words: WordPoolEntry[];
  total: number;
  limit: number;
  offset: number;
}

export interface WordPoolImportResult {
  created: number;
  skipped: number;
  /** Survived the endpoint's `^[a-z]{4,12}$` filter. */
  filtered: number;
  originalCount: number;
}

/**
 * Add words to the pool selection actually draws from.
 *
 * The legacy `/admin/words` endpoint writes the separate `words` table, which
 * neither this screen nor daily delivery reads — a word added there looks
 * saved and never arrives. Enrichment fills in the card afterwards, so this
 * takes bare words rather than definitions.
 */
export async function importWordPool(
  words: string[],
  options: { source?: string; difficultyCategory?: WordDifficulty } = {}
): Promise<WordPoolImportResult> {
  return apiFetch<WordPoolImportResult>('/admin/word-pool/import', {
    method: 'POST',
    body: JSON.stringify({
      words,
      source: options.source ?? 'admin',
      ...(options.difficultyCategory ? { difficultyCategory: options.difficultyCategory } : {}),
    }),
  });
}

export async function fetchWordPool(
  options: {
    limit?: number;
    offset?: number;
    search?: string;
    difficultyCategory?: WordDifficulty;
    status?: WordDetailsStatus;
    enabled?: boolean;
  } = {}
): Promise<WordPoolResponse> {
  const params = new URLSearchParams();
  if (options.limit) params.set('limit', String(options.limit));
  if (options.offset) params.set('offset', String(options.offset));
  if (options.search) params.set('search', options.search);
  if (options.difficultyCategory) params.set('difficultyCategory', options.difficultyCategory);
  if (options.status) params.set('status', options.status);
  if (options.enabled !== undefined) params.set('enabled', String(options.enabled));
  const query = params.toString();
  return apiFetch<WordPoolResponse>(`/admin/word-pool${query ? `?${query}` : ''}`);
}

export interface WordReviewQueueItem {
  id: number;
  word: string;
  enabled: boolean;
  tier: number | null;
  difficultyCategory: WordDifficulty;
  source: string;
  createdAt: string;
  detailsStatus: WordDetailsStatus;
  reviewStatus: WordReviewStatus;
  reviewedAt: string | null;
  reviewedBy: string | null;
  reviewNote: string | null;
  fetchedAt: string | null;
  error: string | null;
  details: WordCard | null;
  rawPayload: unknown;
}

export interface WordReviewQueueResponse {
  words: WordReviewQueueItem[];
  total: number;
  limit: number;
  offset: number;
}

export async function fetchWordReviewQueue(
  options: {
    limit?: number;
    offset?: number;
    reviewStatus?: WordReviewStatus;
    difficultyCategory?: WordDifficulty;
  } = {}
): Promise<WordReviewQueueResponse> {
  const params = new URLSearchParams();
  if (options.limit) params.set('limit', String(options.limit));
  if (options.offset) params.set('offset', String(options.offset));
  if (options.reviewStatus) params.set('reviewStatus', options.reviewStatus);
  if (options.difficultyCategory) params.set('difficultyCategory', options.difficultyCategory);
  const query = params.toString();
  return apiFetch<WordReviewQueueResponse>(`/admin/word-pool/review${query ? `?${query}` : ''}`);
}

export async function approveWordPoolReview(
  id: number,
  payload: { reviewNote?: string; details?: WordCard }
): Promise<{ ok: boolean; reviewStatus: WordReviewStatus }> {
  return apiFetch(`/admin/word/${id}/approve`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function rejectWordPoolReview(
  id: number,
  reviewNote: string
): Promise<{ ok: boolean; reviewStatus: WordReviewStatus; enabled: boolean }> {
  return apiFetch(`/admin/word/${id}/reject`, {
    method: 'POST',
    body: JSON.stringify({ reviewNote }),
  });
}

export async function retryWordPoolReview(id: number): Promise<{ ok: boolean }> {
  return apiFetch(`/admin/word/${id}/retry`, { method: 'POST' });
}

export async function bulkReviewWordPool(payload: {
  wordPoolIds: number[];
  action: 'approve' | 'reject';
  reviewNote?: string;
}): Promise<{ ok: boolean; reviewStatus: WordReviewStatus; updated: number; requested: number }> {
  return apiFetch('/admin/word-pool/review/bulk', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function autoApproveWordPoolQueue(
  limit?: number
): Promise<{ ok: boolean; scanned: number; approved: number; flagged: number }> {
  return apiFetch('/admin/word-pool/review/auto-approve', {
    method: 'POST',
    body: JSON.stringify(limit ? { limit } : {}),
  });
}
