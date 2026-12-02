import { json, safeEqual } from '../_lib/auth.js';
import { loadAccounts, maybeRefresh, resolveAccount, saveAccounts, threads } from '../_lib/threads.js';
import { mergePublications } from '../_lib/publications.js';
import { redactError } from '../_lib/redact-error.js';

/**
 * Text and chain publishing for Hera, after the owner approved the exact text in Hera.
 *
 * - Own bearer token (HERA_THREADS_PUBLISH_TOKEN), separate from the read/search token,
 *   and the native Threads token never leaves this function.
 * - The caller sends the exact approved text plus its SHA-256; the server recomputes it and
 *   refuses any mismatch, so only the bytes the owner saw can go out.
 * - One KV record per Hera approval id is written BEFORE the first Graph call. Any existing
 *   record (published, publishing, failed, partial) blocks a second attempt: an ambiguous
 *   attempt is reconciled by reading Threads, never by retrying. Hera itself runs each
 *   approval once (pending -> executing compare-and-set), so this is the second barrier.
 * - Every published part is read back (id, permalink, exact text) before success, and the
 *   post is recorded in the jom-content calendar as posted.
 */
const MAX_PART = 500;
const MAX_PARTS = 10;
const APPROVAL_ID = /^[A-Za-z0-9_-]{4,80}$/;
const HEX64 = /^[0-9a-f]{64}$/;

export function splitParts(text) {
  return String(text || '').split(/\n\s*---\s*\n/).map((part) => part.trim()).filter(Boolean);
}

export async function sha256(text) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function authorisedHera(request, env) {
  const configured = String(env.HERA_THREADS_PUBLISH_TOKEN || '');
  const header = request.headers.get('Authorization') || '';
  if (configured.length < 24 || !header.startsWith('Bearer ')) return false;
  return safeEqual(header.slice(7), configured, configured);
}

async function waitReady(env, token, creationId, attempts = 10, delayMs = 1000) {
  for (let i = 0; i < attempts; i++) {
    const status = await threads(env, 'GET', '/' + creationId, { fields: 'status,error_message', access_token: token }).catch(() => ({}));
    if (status.status === 'FINISHED') return;
    if (status.status === 'ERROR' || status.status === 'EXPIRED') throw new Error('container ' + status.status + (status.error_message ? ': ' + status.error_message : ''));
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
}

function mytNow() {
  const iso = new Date(Date.now() + 8 * 3600 * 1000).toISOString();
  return { date: iso.slice(0, 10), time: iso.slice(11, 16) };
}

const lockKey = (accountId, approvalId) => `hera_threads_publish:${accountId}:${approvalId}`;

export async function onRequest(context) {
  const { request, env } = context;
  if (!(await authorisedHera(request, env))) return json({ success: false, error: 'unauthorized' }, 401);
  if (!env.JOM_CONTENT) return json({ success: false, error: 'KV binding not available' }, 500);
  const url = new URL(request.url);

  // GET ?approvalId= : what happened to an attempt (for reconciliation), no Graph call.
  if (request.method === 'GET') {
    const approvalId = String(url.searchParams.get('approvalId') || '');
    if (!APPROVAL_ID.test(approvalId)) return json({ success: false, error: 'approvalId required' }, 400);
    const account = resolveAccount(await loadAccounts(env), '');
    if (!account) return json({ success: false, error: 'threads_not_configured' }, 409);
    const record = await env.JOM_CONTENT.get(lockKey(account.id, approvalId), { type: 'json' });
    return json({ success: true, state: record?.state || 'none', ids: record?.ids || [], urls: record?.urls || [], error: record?.error || '' });
  }
  if (request.method !== 'POST') return json({ success: false, error: 'method not allowed' }, 405);

  let body = {};
  try { body = await request.json(); } catch { return json({ success: false, error: 'invalid_body' }, 400); }
  const text = typeof body.text === 'string' ? body.text.replace(/\r\n/g, '\n').trim() : '';
  const approvalId = String(body.approvalId || '');
  const digest = String(body.sha256 || '').toLowerCase();
  if (!text) return json({ success: false, error: 'text required' }, 400);
  if (!APPROVAL_ID.test(approvalId)) return json({ success: false, error: 'approvalId required' }, 400);
  if (!HEX64.test(digest) || digest !== await sha256(text)) return json({ success: false, error: 'sha256_mismatch', message: 'Teks berbeza dari yang diluluskan.' }, 409);

  const parts = splitParts(text);
  if (!parts.length) return json({ success: false, error: 'empty' }, 422);
  if (parts.length > MAX_PARTS) return json({ success: false, error: 'too_many_parts', message: `Maksimum ${MAX_PARTS} bahagian.` }, 422);
  const tooLong = parts.findIndex((part) => [...part].length > MAX_PART);
  if (tooLong !== -1) return json({ success: false, error: 'too_long', message: `Bahagian ${tooLong + 1} melebihi ${MAX_PART} aksara.` }, 422);

  let accounts = await loadAccounts(env);
  let auth = resolveAccount(accounts, String(body.accountId || '').trim());
  if (!auth) return json({ success: false, error: 'threads_not_configured' }, 409);

  const key = lockKey(auth.id, approvalId);
  const prior = await env.JOM_CONTENT.get(key, { type: 'json' });
  if (prior) {
    const error = prior.state === 'published' ? 'already_posted' : 'reconciliation_required';
    return json({ success: false, error, state: prior.state, ids: prior.ids || [], urls: prior.urls || [], message: error === 'already_posted' ? 'Approval ni dah dipost.' : 'Cubaan sebelum ni tak pasti. Semak Threads, jangan ulang.' }, 409);
  }
  const record = { state: 'publishing', approvalId, sha256: digest, accountId: auth.id, username: auth.username, startedAt: new Date().toISOString(), total: parts.length, ids: [], urls: [] };
  await env.JOM_CONTENT.put(key, JSON.stringify(record));

  const refreshed = await maybeRefresh(env, auth);
  auth = refreshed.account;
  if (refreshed.changed) {
    accounts = accounts.map((account) => (account.id === auth.id ? auth : account));
    await saveAccounts(env, accounts);
  }

  try {
    for (let i = 0; i < parts.length; i++) {
      const create = { media_type: 'TEXT', text: parts[i], access_token: auth.token };
      if (i > 0) create.reply_to_id = record.ids[i - 1];
      const container = await threads(env, 'POST', `/${auth.userId}/threads`, create);
      await waitReady(env, auth.token, container.id);
      const published = await threads(env, 'POST', `/${auth.userId}/threads_publish`, { creation_id: container.id, access_token: auth.token });
      record.ids.push(String(published.id));
      record.urls.push('');
      await env.JOM_CONTENT.put(key, JSON.stringify(record));
    }
  } catch (error) {
    record.state = record.ids.length ? 'partial' : 'failed';
    record.error = redactError(error, env, [auth.token]);
    await env.JOM_CONTENT.put(key, JSON.stringify(record));
    return json({ success: false, error: record.state, published: record.ids.length, total: parts.length, ids: record.ids, message: record.ids.length ? `Bahagian 1-${record.ids.length} dah keluar, selebihnya gagal: ${record.error}. Jangan ulang.` : `Gagal post: ${record.error}` }, 424);
  }

  // Read back every part: id, permalink and the exact text.
  const mismatches = [];
  for (let i = 0; i < record.ids.length; i++) {
    try {
      const back = await threads(env, 'GET', '/' + record.ids[i], { fields: 'id,permalink,text,timestamp', access_token: auth.token });
      record.urls[i] = back.permalink || '';
      if (String(back.text || '').trim() !== parts[i]) mismatches.push(i + 1);
    } catch { mismatches.push(i + 1); }
  }
  record.state = 'published';
  record.publishedAt = new Date().toISOString();
  record.verified = mismatches.length === 0;
  if (mismatches.length) record.unverifiedParts = mismatches;
  await env.JOM_CONTENT.put(key, JSON.stringify(record));

  // Calendar registry: one posted record per Hera approval.
  const now = mytNow();
  let calendarId = '';
  try {
    const posts = (await env.JOM_CONTENT.get('posts', { type: 'json' })) || [];
    calendarId = `hera-${approvalId}`;
    if (!posts.some((post) => post.id === calendarId)) {
      const title = String(body.title || parts[0].split('\n')[0]).slice(0, 120);
      posts.push({
        id: calendarId,
        title,
        platform: 'threads',
        pillar: String(body.pillar || 'Engage'),
        caption: text,
        actualContent: text,
        status: 'posted',
        approved: true,
        date: now.date,
        time: now.time,
        postedUrl: record.urls[0] || '',
        publishedAccounts: [{ accountId: auth.id, userId: auth.userId, username: auth.username, ids: record.ids, urls: record.urls, publishedAt: record.publishedAt }],
        publications: mergePublications([], record.ids.map((id, i) => ({ platform: 'threads', accountId: auth.id, accountUsername: auth.username, externalId: id, url: record.urls[i] || '', status: 'published', kind: parts.length > 1 ? 'chain' : 'text', publishedAt: record.publishedAt }))),
        notes: `PUBLISHED via Hera (approval ${approvalId}, sha256 ${digest.slice(0, 12)}) to @${auth.username} ${now.date} ${now.time} MYT (${parts.length} bahagian).`,
        createdAt: record.publishedAt,
        updatedAt: record.publishedAt,
      });
      await env.JOM_CONTENT.put('posts', JSON.stringify(posts));
    }
  } catch { calendarId = ''; }

  return json({ success: true, verified: record.verified, parts: parts.length, ids: record.ids, urls: record.urls, postedUrl: record.urls[0] || '', username: auth.username, calendarId, unverifiedParts: record.unverifiedParts || [] });
}
