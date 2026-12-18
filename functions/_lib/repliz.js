/**
 * Repliz public API client for TikTok / YouTube distribution.
 * Replaces Zernio (owner decision, 17 Dec 2026). Threads stays on the official
 * Threads API (threads-publish.js); Facebook/Instagram stay on meta-publish.js.
 *
 * Base: https://api.repliz.com/public
 * Auth: Basic base64(REPLIZ_ACCESS_KEY:REPLIZ_SECRET_KEY)
 * One schedule posts to exactly one connected account. "Post now" is a schedule
 * whose scheduleAt is now; Repliz picks due schedules up every minute.
 * Docs: https://docs.repliz.com/api/schedule/create-schedule
 */
const BASE = 'https://api.repliz.com/public';

export const SOCIAL_PLATFORMS = ['tiktok', 'youtube'];
export const PROVIDER = 'repliz';

export function configured(env) {
  return Boolean(env && env.REPLIZ_ACCESS_KEY && env.REPLIZ_SECRET_KEY);
}

function authorization(env) {
  return 'Basic ' + btoa(String(env.REPLIZ_ACCESS_KEY) + ':' + String(env.REPLIZ_SECRET_KEY));
}

async function call(env, path, { method = 'GET', body = null } = {}) {
  if (!configured(env)) throw new Error('Repliz belum dikonfigurasi');
  const headers = { Authorization: authorization(env), Accept: 'application/json' };
  if (body) headers['Content-Type'] = 'application/json';
  const response = await fetch(BASE + path, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (response.status === 204) return {};
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.message || data.error || 'Repliz HTTP ' + response.status);
    error.status = response.status;
    throw error;
  }
  return data;
}

/** Connected TikTok / YouTube accounts only (client pages and other platforms are never listed). */
export async function listAccounts(env) {
  const accounts = [];
  for (let page = 1; page <= 5; page += 1) {
    const query = new URLSearchParams({ page: String(page), limit: '100', status: 'connected' });
    SOCIAL_PLATFORMS.forEach((type) => query.append('types[]', type));
    const data = await call(env, '/account?' + query.toString());
    for (const account of data.docs || []) {
      if (!SOCIAL_PLATFORMS.includes(account.type) || account.isConnected === false) continue;
      accounts.push({
        id: String(account._id || account.id || ''),
        platform: account.type,
        username: account.username || account.name || '',
        displayName: account.name || '',
      });
    }
    if (!data.hasNextPage || page >= Number(data.totalPages || 1)) break;
  }
  return accounts.filter((account) => account.id);
}

export async function createSchedule(env, payload) {
  const data = await call(env, '/schedule', { method: 'POST', body: payload });
  return String(data.scheduleId || data._id || data.id || '');
}

export async function getSchedule(env, id) {
  return call(env, '/schedule/' + encodeURIComponent(id));
}

export async function removeSchedule(env, id) {
  return call(env, '/schedule/' + encodeURIComponent(id), { method: 'DELETE' });
}

/** Repliz schedule status -> canonical publication status. */
export function publicationStatus(status) {
  switch (String(status || '').toLowerCase()) {
    case 'pending': return 'pending';
    case 'process': return 'publishing';
    case 'success': return 'published';
    case 'error': return 'failed';
    default: return 'reconciliation_required';
  }
}

export function scheduleResult(doc, platform) {
  const status = publicationStatus(doc.status);
  return {
    target: platform,
    provider: PROVIDER,
    id: String(doc._id || doc.id || ''),
    status,
    url: String(doc.postUrl || ''),
    postId: String(doc.postId || ''),
    scheduleAt: doc.scheduleAt || '',
    error: status === 'failed' ? String(doc.errorMessage || 'Repliz gagal publish').slice(0, 300) : '',
  };
}
