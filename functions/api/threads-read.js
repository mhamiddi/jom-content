import { safeEqual, json } from '../_lib/auth.js';
import { loadAccounts, maybeRefresh, resolveAccount, saveAccounts, threads } from '../_lib/threads.js';

/**
 * Read-only Threads access for Hera.
 *
 * Same Hera bearer token as /api/threads-search, and the native Threads token never
 * leaves this function. Only the GET actions below exist: no publish, reply, hide,
 * delete or account management. Provider paging URLs (which carry access_token) are
 * replaced by cursors before anything is returned.
 */
const POST_FIELDS = 'id,text,permalink,timestamp,media_type,is_reply,shortcode,username';
const POST_METRICS = 'views,likes,replies,reposts,quotes,shares';
const ACCOUNT_METRICS = new Set(['views', 'likes', 'replies', 'reposts', 'quotes', 'followers_count']);
const ID = /^\d{1,30}$/;
const USERNAME = /^[A-Za-z0-9._]{1,30}$/;

async function authorisedHera(request, env) {
  const configured = String(env.HERA_THREADS_SEARCH_TOKEN || '');
  const header = request.headers.get('Authorization') || '';
  if (!configured || !header.startsWith('Bearer ')) return false;
  return safeEqual(header.slice(7), configured, configured);
}

const clampLimit = (raw, fallback = 10) => {
  const n = Number(raw || fallback);
  return Number.isFinite(n) ? Math.max(1, Math.min(25, Math.floor(n))) : fallback;
};

function paging(data) {
  return {
    after: data?.paging?.cursors?.after || '',
    has_next: Boolean(data?.paging?.next),
  };
}

/** Strip anything that could be a credential-bearing URL before returning provider data. */
export function redact(value) {
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, inner] of Object.entries(value)) {
      if (key === 'next' || key === 'previous') continue;
      out[key] = redact(inner);
    }
    return out;
  }
  if (typeof value === 'string' && /[?&](access_token|refresh_token)=/i.test(value)) return '[redacted-url]';
  return value;
}

/** action -> { path, params } built only from validated input. */
export function plan(action, q) {
  const limit = clampLimit(q.get('limit'));
  const after = String(q.get('after') || '').slice(0, 300);
  const withCursor = (params) => (after ? { ...params, after } : params);
  const id = String(q.get('id') || '');
  switch (action) {
    case 'me':
      return { path: '/me', params: { fields: 'id,username,name,threads_biography,threads_profile_picture_url' } };
    case 'my_posts':
      return { path: '/me/threads', params: withCursor({ fields: POST_FIELDS, limit: String(limit) }) };
    case 'post':
      if (!ID.test(id)) return { error: 'id must be a numeric Threads media id' };
      return { path: `/${id}`, params: { fields: `${POST_FIELDS},root_post,replied_to` } };
    case 'post_insights':
      if (!ID.test(id)) return { error: 'id must be a numeric Threads media id' };
      return { path: `/${id}/insights`, params: { metric: POST_METRICS } };
    case 'replies':
      if (!ID.test(id)) return { error: 'id must be a numeric Threads media id' };
      return { path: `/${id}/${q.get('scope') === 'conversation' ? 'conversation' : 'replies'}`, params: withCursor({ fields: 'id,text,username,permalink,timestamp,hide_status', reverse: 'false', limit: String(limit) }) };
    case 'mentions':
      return { path: '/me/mentions', params: withCursor({ fields: 'id,text,username,permalink,timestamp', limit: String(limit) }) };
    case 'account_insights': {
      const metrics = String(q.get('metrics') || 'views,likes,replies,reposts,quotes,followers_count')
        .split(',').map((m) => m.trim()).filter((m) => ACCOUNT_METRICS.has(m));
      if (!metrics.length) return { error: 'no supported metrics' };
      const params = { metric: [...new Set(metrics)].join(',') };
      for (const key of ['since', 'until']) {
        const v = String(q.get(key) || '');
        if (/^\d{10}$/.test(v)) params[key] = v;
      }
      return { path: '/me/threads_insights', params };
    }
    case 'profile': {
      const username = String(q.get('username') || '').replace(/^@/, '');
      if (!USERNAME.test(username)) return { error: 'username is required (letters, digits, . and _)' };
      return { path: '/profile_lookup', params: { username } };
    }
    case 'profile_posts': {
      const username = String(q.get('username') || '').replace(/^@/, '');
      if (!USERNAME.test(username)) return { error: 'username is required (letters, digits, . and _)' };
      return { path: '/profile_posts', params: withCursor({ username, fields: 'id,text,permalink,timestamp,media_type', limit: String(limit) }) };
    }
    case 'publishing_limit':
      return { path: '/me/threads_publishing_limit', params: { fields: 'quota_usage,config,reply_quota_usage,reply_config' } };
    default:
      return { error: 'unknown action' };
  }
}

export const ACTIONS = ['me', 'my_posts', 'post', 'post_insights', 'replies', 'mentions', 'account_insights', 'profile', 'profile_posts', 'publishing_limit'];

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method !== 'GET') return json({ success: false, error: 'method not allowed' }, 405);
  if (!(await authorisedHera(request, env))) return json({ success: false, error: 'unauthorized' }, 401);
  if (!env.JOM_CONTENT) return json({ success: false, error: 'KV binding not available' }, 500);

  const url = new URL(request.url);
  const action = String(url.searchParams.get('action') || '');
  if (!ACTIONS.includes(action)) return json({ success: false, error: `action must be one of ${ACTIONS.join(', ')}` }, 400);
  const planned = plan(action, url.searchParams);
  if (planned.error) return json({ success: false, error: planned.error }, 400);

  const accounts = await loadAccounts(env);
  const selected = resolveAccount(accounts, String(url.searchParams.get('accountId') || '').trim());
  if (!selected?.token) return json({ success: false, error: 'threads_not_configured' }, 409);
  const refreshed = await maybeRefresh(env, selected);
  if (refreshed.changed) await saveAccounts(env, accounts.map((a) => (a.id === selected.id ? refreshed.account : a)));

  try {
    const data = await threads(env, 'GET', planned.path, { ...planned.params, access_token: refreshed.account.token });
    return json({
      success: true,
      source: 'threads_api',
      action,
      retrieved_at: new Date().toISOString(),
      account: { id: refreshed.account.id, username: refreshed.account.username },
      data: redact(Array.isArray(data.data) ? data.data : (data.data ?? data)),
      paging: paging(data),
    });
  } catch (error) {
    const message = String(error.message || error).replace(/access_token=[^&\s]+/gi, 'access_token=[redacted]').slice(0, 300);
    // Cloudflare swaps a function's 502 for its own plain-text page, which hides the reason
    // from Hera. A Meta permission error (code 10) is 403; anything else from the provider is 424.
    const permission = /\(10\)|does not have permission/i.test(message);
    const hint = permission && (action === 'profile' || action === 'profile_posts')
      ? 'Meta app has no threads_profile_discovery access yet (App Review needed); other profiles cannot be read.'
      : undefined;
    return json({ success: false, source: 'threads_api', action, error: message, ...(hint ? { hint } : {}) }, permission ? 403 : 424);
  }
}
