import { enforced, json } from '../_lib/auth.js';
import {
  PROVIDER, SOCIAL_PLATFORMS, configured, createSchedule, getSchedule, listAccounts, removeSchedule, scheduleResult,
} from '../_lib/repliz.js';
import { MISSING_POST_CAPTION, publishCaption } from '../_lib/caption.js';
import { mergePublications } from '../_lib/publications.js';
import { canTransitionPost, transitionPost } from '../_lib/post-state.js';
import { redactError } from '../_lib/redact-error.js';

/**
 * Publish or schedule an existing calendar post to TikTok and/or YouTube through Repliz.
 * (Zernio before 18 Dec 2026. Threads keeps its own route: /api/threads-publish.)
 *
 * GET  /api/social-publish                         -> connected Repliz TikTok/YouTube accounts
 * POST /api/social-publish?id=<post>               -> body { caption, accounts:[{platform,accountId}] | targets,
 *                                                     mediaUrl, mediaType, carouselImages, title,
 *                                                     mode: 'publish' | 'schedule' | 'draft', scheduleAt }
 * POST /api/social-publish?id=<post>&action=sync   -> refresh Repliz status of this post's schedules
 * POST /api/social-publish?id=<post>&action=cancel -> body { accountId }: remove a pending schedule
 *
 * One Repliz schedule per account. 'publish' schedules for now (out within about a minute),
 * 'schedule' for a future time, 'draft' sends to the TikTok inbox only. Every create is guarded
 * by a per post + account KV lock and by the post's own publication records, so a repeat click
 * or a retry never makes a second schedule for the same account. The UI asks for confirmation.
 */

const LIVE = new Set(['pending', 'publishing', 'published']);
const MIN_LEAD_MS = 2 * 60 * 1000;
const MAX_AHEAD_MS = 365 * 24 * 3600 * 1000;

function mytNow() {
  const iso = new Date(Date.now() + 8 * 3600 * 1000).toISOString();
  return { date: iso.slice(0, 10), time: iso.slice(11, 16) };
}

function mytLabel(iso) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const s = new Date(t + 8 * 3600 * 1000).toISOString();
  return s.slice(0, 10) + ' ' + s.slice(11, 16) + ' MYT';
}

function httpUrl(value) {
  try {
    const url = new URL(String(value || ''));
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.toString() : '';
  } catch { return ''; }
}

function lockKey(postId, accountId, mode) {
  return 'repliz_publish:' + postId + ':' + accountId + (mode === 'draft' ? ':draft' : '');
}

/** Move the post along its lifecycle where allowed; never throw for a side status. */
function softTransition(post, next, metadata) {
  try {
    if (post.status === next) return post;
    if (canTransitionPost(post.status, next)) return transitionPost(post, next, metadata);
    if (canTransitionPost(post.status, 'publishing') && canTransitionPost('publishing', next)) {
      return transitionPost(transitionPost(post, 'publishing', metadata), next, metadata);
    }
  } catch { /* unknown legacy status: keep it */ }
  return post;
}

function socialItems(post) {
  return Array.isArray(post.socialPublications) ? post.socialPublications : [];
}

/** Existing record that blocks a new schedule for this account (legacy Zernio records have no accountId). */
function blockingRecord(post, platform, accountId) {
  const records = [
    ...socialItems(post),
    ...(Array.isArray(post.publications) ? post.publications : []),
  ];
  return records.find((item) => {
    const target = item.platform || item.target;
    if (target !== platform) return false;
    if (!item.accountId) return item.status === 'published';
    return item.accountId === accountId && LIVE.has(item.status);
  }) || null;
}

async function loadPosts(env) {
  return (await env.JOM_CONTENT.get('posts', { type: 'json' })) || [];
}

async function savePost(env, postId, mutate) {
  const posts = await loadPosts(env);
  const index = posts.findIndex((item) => item && item.id === postId);
  if (index === -1) return null;
  posts[index] = mutate(posts[index]);
  await env.JOM_CONTENT.put('posts', JSON.stringify(posts));
  return posts[index];
}

function toPublication(item) {
  return {
    platform: item.target,
    accountId: item.accountId || '',
    accountUsername: item.accountUsername || '',
    externalId: item.id,
    url: item.url || '',
    status: item.status,
    kind: 'repliz-schedule',
    error: item.error || '',
    publishedAt: item.status === 'published' ? (item.publishedAt || new Date().toISOString()) : null,
  };
}

/** Overall post status from its Repliz schedules (other providers keep their own records). */
function rollupStatus(post, metadata) {
  const items = socialItems(post).filter((item) => item.provider === PROVIDER);
  if (!items.length) return post;
  const open = items.filter((item) => item.status === 'pending' || item.status === 'publishing');
  const published = items.filter((item) => item.status === 'published');
  const failed = items.filter((item) => item.status === 'failed' || item.status === 'reconciliation_required');
  // A post already live elsewhere (Threads, Meta, legacy Zernio) counts as published for the rollup.
  const liveElsewhere = (Array.isArray(post.publications) ? post.publications : [])
    .some((item) => item && item.status === 'published' && item.kind !== 'repliz-schedule');
  if (liveElsewhere && !published.length) published.push({ status: 'published' });
  if (items.some((item) => item.status === 'publishing')) return softTransition(post, 'publishing', metadata);
  if (open.length) return post.status === 'publishing' ? post : softTransition(post, 'scheduled', metadata);
  if (failed.length && !published.length) return softTransition(post, failed.some((i) => i.status === 'reconciliation_required') ? 'reconciliation_required' : 'failed', metadata);
  if (failed.length) return softTransition(post, 'partial', metadata);
  return softTransition(post, 'posted', metadata);
}

async function handleGet(env) {
  if (!configured(env)) {
    return json({ success: true, configured: false, provider: PROVIDER, accounts: [], platforms: SOCIAL_PLATFORMS });
  }
  try {
    const accounts = await listAccounts(env);
    return json({ success: true, configured: true, provider: PROVIDER, platforms: SOCIAL_PLATFORMS, accounts });
  } catch (error) {
    return json({ success: false, configured: true, provider: PROVIDER, error: 'accounts_failed', message: redactError(error, env) }, 502);
  }
}

async function handleSync(env, postId) {
  const post = (await loadPosts(env)).find((item) => item.id === postId);
  if (!post) return json({ success: false, error: 'post_not_found' }, 404);
  const updates = new Map();
  for (const item of socialItems(post)) {
    if (item.provider !== PROVIDER || !item.id || !['pending', 'publishing', 'reconciliation_required'].includes(item.status)) continue;
    try {
      const doc = await getSchedule(env, item.id);
      updates.set(item.id, scheduleResult(doc, item.target));
    } catch (error) {
      if (error.status === 404) updates.set(item.id, { status: 'failed', error: 'Jadual tiada lagi di Repliz (dipadam di Repliz?).' });
      // Other errors: leave the record as it is and report below.
    }
  }
  const metadata = { platform: PROVIDER };
  const saved = await savePost(env, postId, (current) => {
    const now = new Date().toISOString();
    const items = socialItems(current).map((item) => {
      const fresh = updates.get(item.id);
      if (!fresh || item.provider !== PROVIDER) return item;
      return {
        ...item,
        status: fresh.status,
        url: fresh.url || item.url || '',
        postId: fresh.postId || item.postId || '',
        error: fresh.error || '',
        ...(fresh.status === 'published' && !item.publishedAt ? { publishedAt: now } : {}),
        syncedAt: now,
      };
    });
    const changed = items.filter((item) => updates.has(item.id));
    let next = { ...current, socialPublications: items };
    if (changed.length) {
      next.publications = mergePublications(current.publications, changed.map(toPublication));
      next.updatedAt = now;
      next = rollupStatus(next, metadata);
    }
    return next;
  });
  for (const item of socialItems(saved || {})) {
    if (item.provider !== PROVIDER || !updates.has(item.id) || !item.accountId) continue;
    const state = item.status === 'published' ? 'published' : item.status === 'failed' ? 'failed' : item.status === 'pending' ? 'scheduled' : 'publishing';
    await env.JOM_CONTENT.put(lockKey(postId, item.accountId, 'publish'), JSON.stringify({ state, id: item.id, updatedAt: new Date().toISOString() }));
  }
  return json({
    success: true,
    checked: updates.size,
    status: saved?.status || post.status,
    results: socialItems(saved || post).filter((item) => item.provider === PROVIDER),
  });
}

async function handleCancel(env, postId, body) {
  const accountId = String(body.accountId || '').trim();
  if (!accountId) return json({ success: false, error: 'accountId required' }, 400);
  const post = (await loadPosts(env)).find((item) => item.id === postId);
  if (!post) return json({ success: false, error: 'post_not_found' }, 404);
  const item = socialItems(post).find((x) => x.provider === PROVIDER && x.accountId === accountId && x.status === 'pending');
  if (!item) return json({ success: false, error: 'no_pending_schedule', message: 'Tiada jadual menunggu untuk akaun ni.' }, 404);
  let doc;
  try { doc = await getSchedule(env, item.id); } catch (error) {
    return json({ success: false, error: 'status_failed', message: 'Tak dapat semak Repliz: ' + redactError(error, env) }, 502);
  }
  if (doc.status !== 'pending') {
    return json({ success: false, error: 'not_pending', message: 'Jadual dah mula diproses di Repliz. Tak boleh batal dari sini.', status: doc.status }, 409);
  }
  try { await removeSchedule(env, item.id); } catch (error) {
    return json({ success: false, error: 'cancel_failed', message: 'Repliz tolak: ' + redactError(error, env) }, 502);
  }
  const now = new Date().toISOString();
  await savePost(env, postId, (current) => {
    const items = socialItems(current).map((x) => (x.id === item.id ? { ...x, status: 'failed', error: 'Jadual dibatalkan', cancelledAt: now } : x));
    let next = {
      ...current,
      socialPublications: items,
      publications: mergePublications(current.publications, [{ ...toPublication(item), status: 'failed', error: 'Jadual dibatalkan' }]),
      updatedAt: now,
      notes: (current.notes ? current.notes + '\n' : '') + 'Jadual Repliz ' + item.target + ' @' + (item.accountUsername || accountId) + ' dibatalkan ' + mytNow().date + ' ' + mytNow().time + ' MYT.',
    };
    const stillOpen = items.some((x) => x.provider === PROVIDER && (x.status === 'pending' || x.status === 'publishing'));
    if (!stillOpen && next.status === 'scheduled') {
      const history = Array.isArray(next.statusHistory) ? next.statusHistory : [];
      const before = [...history].reverse().find((event) => event.to === 'scheduled')?.from || 'approved';
      next = softTransition(next, before, { platform: PROVIDER, accountId });
    }
    return next;
  });
  await env.JOM_CONTENT.delete(lockKey(postId, accountId, 'publish'));
  return json({ success: true, cancelled: item.id });
}

export async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);

  if (request.method === 'GET') return handleGet(env);
  if (request.method !== 'POST') return json({ success: false, error: 'method not allowed' }, 405);
  if (!enforced(env)) return json({ success: false, error: 'lock_off', message: 'API lock belum aktif.' }, 403);
  if (!configured(env)) return json({ success: false, error: 'not_configured', message: 'Kunci Repliz belum dipasang.' }, 503);
  if (!env.JOM_CONTENT) return json({ success: false, error: 'KV binding not available' }, 500);

  const postId = String(url.searchParams.get('id') || '').trim();
  if (!postId) return json({ success: false, error: 'id required' }, 400);

  let body = {};
  try { body = await request.json(); } catch { /* rejected below where needed */ }
  if (!body || typeof body !== 'object' || Array.isArray(body)) body = {};

  const action = url.searchParams.get('action') || '';
  if (action === 'sync') return handleSync(env, postId);
  if (action === 'cancel') return handleCancel(env, postId, body);
  if (action) return json({ success: false, error: 'unknown_action' }, 400);

  const mode = ['draft', 'schedule'].includes(body.mode) ? body.mode : 'publish';
  const mediaUrl = httpUrl(body.mediaUrl);
  const carouselImages = Array.isArray(body.carouselImages)
    ? body.carouselImages.map(httpUrl).filter(Boolean).slice(0, 10)
    : [];
  const isCarousel = carouselImages.length >= 2;

  // Requested accounts: explicit per-account choice, or one platform name that maps to a single account.
  const wanted = Array.isArray(body.accounts) && body.accounts.length
    ? body.accounts.map((a) => ({ platform: String(a?.platform || ''), accountId: String(a?.accountId || '') }))
    : (Array.isArray(body.targets) ? body.targets : []).map((platform) => ({ platform: String(platform || ''), accountId: '' }));
  const requested = wanted.filter((a) => SOCIAL_PLATFORMS.includes(a.platform));
  if (!requested.length) return json({ success: false, error: 'targets required', message: 'Pilih akaun TikTok atau YouTube.' }, 400);
  const platformsWanted = [...new Set(requested.map((a) => a.platform))];

  if (mode === 'draft' && platformsWanted.some((p) => p !== 'tiktok')) {
    return json({ success: false, error: 'draft_unsupported', message: 'Draft hanya untuk TikTok (masuk inbox TikTok).' }, 400);
  }
  if (isCarousel && platformsWanted.includes('youtube')) {
    return json({ success: false, error: 'carousel_unsupported', message: 'YouTube tak terima carousel. Pilih TikTok sahaja atau guna video.' }, 400);
  }
  if (!mediaUrl && !isCarousel) return json({ success: false, error: 'media_required', message: 'TikTok dan YouTube perlukan URL media https.' }, 400);

  let scheduleAt = new Date().toISOString();
  if (mode === 'schedule') {
    const at = Date.parse(String(body.scheduleAt || ''));
    if (!Number.isFinite(at)) return json({ success: false, error: 'schedule_required', message: 'Pilih tarikh dan masa jadual.' }, 400);
    if (at < Date.now() + MIN_LEAD_MS) return json({ success: false, error: 'schedule_past', message: 'Masa jadual mesti sekurang-kurangnya 2 minit dari sekarang. Guna "Post sekarang" untuk terus.' }, 400);
    if (at > Date.now() + MAX_AHEAD_MS) return json({ success: false, error: 'schedule_too_far', message: 'Masa jadual lebih setahun ke depan.' }, 400);
    scheduleAt = new Date(at).toISOString();
  }

  const posts = await loadPosts(env);
  const post = posts.find((item) => item.id === postId);
  if (!post) return json({ success: false, error: 'post_not_found' }, 404);
  if (post.status === 'rejected') return json({ success: false, error: 'rejected', message: 'Post ni berstatus rejected.' }, 422);

  // The server copy is the source of truth; the client echo only catches a stale tab.
  const caption = publishCaption(post);
  if (!caption) return json({ success: false, error: 'caption_required', message: MISSING_POST_CAPTION }, 422);
  if (typeof body.caption === 'string' && body.caption.trim() && body.caption.trim() !== caption) {
    return json({ success: false, error: 'stale', message: 'Caption di server lain dari yang kau nampak. Refresh dashboard dulu.' }, 409);
  }

  const title = String(body.title || post.title || '').trim();
  if (platformsWanted.includes('youtube') && !title) {
    return json({ success: false, error: 'title_required', message: 'YouTube perlukan tajuk.' }, 400);
  }

  let accounts = [];
  try {
    accounts = await listAccounts(env);
  } catch (error) {
    return json({ success: false, error: 'accounts_failed', message: redactError(error, env) }, 502);
  }

  const selections = [];
  for (const want of requested) {
    let account;
    if (want.accountId) {
      account = accounts.find((a) => a.id === want.accountId && a.platform === want.platform);
      if (!account) return json({ success: false, error: 'account_missing', message: 'Akaun ' + want.platform + ' yang dipilih tiada atau terputus di Repliz.' }, 400);
    } else {
      const options = accounts.filter((a) => a.platform === want.platform);
      if (!options.length) return json({ success: false, error: 'account_missing', message: 'Tiada akaun ' + want.platform + ' disambung di Repliz.' }, 400);
      if (options.length > 1) return json({ success: false, error: 'account_required', message: 'Ada ' + options.length + ' akaun ' + want.platform + ' di Repliz. Pilih akaun mana.', accounts: options }, 400);
      account = options[0];
    }
    if (!selections.some((s) => s.id === account.id)) selections.push(account);
  }

  // Duplicate protection: the post's own records, then the per-account lock.
  if (mode !== 'draft') {
    for (const account of selections) {
      const record = blockingRecord(post, account.platform, account.id);
      if (record) {
        const scheduled = record.status === 'pending';
        return json({
          success: false,
          error: scheduled ? 'already_scheduled' : 'already_posted',
          message: (scheduled ? 'Dah ada jadual ' : 'Dah diposkan ke ') + account.platform + ' @' + account.username + '. Tak hantar lagi.',
        }, 409);
      }
    }
  }
  for (const account of selections) {
    const prior = await env.JOM_CONTENT.get(lockKey(postId, account.id, mode), { type: 'json' });
    if (!prior) continue;
    if (prior.state === 'creating') return json({ success: false, error: 'in_progress', message: 'Post ni sedang dihantar ke Repliz untuk @' + account.username + '.' }, 409);
    if (prior.state === 'uncertain') return json({ success: false, error: 'reconciliation_required', message: 'Hantaran lepas ke @' + account.username + ' tak pasti. Semak Repliz dulu.' }, 409);
    if (mode === 'draft' && prior.state === 'draft') return json({ success: false, error: 'already_drafted', message: 'Draft dah dihantar ke inbox TikTok @' + account.username + '.' }, 409);
    if (mode !== 'draft' && ['scheduled', 'publishing', 'published'].includes(prior.state)) {
      return json({ success: false, error: prior.state === 'scheduled' ? 'already_scheduled' : 'already_posted', message: 'Dah ada hantaran Repliz untuk @' + account.username + '.' }, 409);
    }
  }

  const type = isCarousel ? 'album' : body.mediaType === 'image' ? 'image' : 'video';
  const medias = isCarousel
    ? carouselImages.map((imageUrl) => ({ type: 'image', url: imageUrl }))
    : [{ type: type === 'image' ? 'image' : 'video', url: mediaUrl }];

  const results = [];
  const metadata = { platform: PROVIDER, accountId: selections[0]?.id || '' };
  for (const account of selections) {
    const key = lockKey(postId, account.id, mode);
    await env.JOM_CONTENT.put(key, JSON.stringify({ state: 'creating', startedAt: new Date().toISOString(), mode }));
    const payload = {
      ...(title ? { title: title.slice(0, account.platform === 'youtube' ? 100 : 90) } : {}),
      description: caption,
      type,
      medias,
      replies: [],
      accountId: account.id,
      scheduleAt,
      ...(mode === 'draft' ? { additionalInfo: { isDraft: true } } : {}),
    };
    let scheduleId = '';
    try {
      scheduleId = await createSchedule(env, payload);
    } catch (error) {
      const message = redactError(error, env);
      await env.JOM_CONTENT.put(key, JSON.stringify({ state: 'failed', error: message, at: new Date().toISOString(), mode }));
      results.push({ target: account.platform, accountId: account.id, accountUsername: account.username, ok: false, status: 'failed', error: message });
      continue;
    }
    if (!scheduleId) {
      await env.JOM_CONTENT.put(key, JSON.stringify({ state: 'uncertain', error: 'provider_missing_id', at: new Date().toISOString(), mode }));
      results.push({ target: account.platform, accountId: account.id, accountUsername: account.username, ok: false, status: 'reconciliation_required', error: 'Repliz terima tetapi tiada schedule ID. Semak Repliz sebelum cuba lagi.' });
      continue;
    }
    const state = mode === 'draft' ? 'draft' : mode === 'schedule' ? 'scheduled' : 'publishing';
    await env.JOM_CONTENT.put(key, JSON.stringify({ state, id: scheduleId, scheduleAt, at: new Date().toISOString(), mode }));
    results.push({
      target: account.platform,
      accountId: account.id,
      accountUsername: account.username,
      ok: true,
      id: scheduleId,
      status: mode === 'draft' ? 'draft' : mode === 'schedule' ? 'pending' : 'publishing',
      scheduleAt,
    });
  }

  // Record live schedules on the post (drafts stay in the TikTok inbox and are only noted).
  const now = new Date().toISOString();
  const okResults = results.filter((r) => r.ok);
  const recorded = results.filter((r) => mode !== 'draft' && (r.ok || r.status === 'reconciliation_required'));
  const saved = await savePost(env, postId, (current) => {
    let next = { ...current };
    if (recorded.length) {
      const fresh = recorded.map((r) => ({
        target: r.target,
        provider: PROVIDER,
        accountId: r.accountId,
        accountUsername: r.accountUsername,
        id: r.id || '',
        status: r.status,
        url: '',
        scheduleAt: r.scheduleAt || scheduleAt,
        error: r.ok ? '' : r.error,
        createdAt: now,
      }));
      const replaced = new Set(fresh.map((r) => r.target + ':' + r.accountId));
      next.socialPublications = [
        ...socialItems(current).filter((item) => !(item.provider === PROVIDER && replaced.has(item.target + ':' + item.accountId) && !LIVE.has(item.status))),
        ...fresh,
      ];
      next.publications = mergePublications(current.publications, fresh.filter((r) => r.id).map(toPublication));
      next = rollupStatus(next, metadata);
    }
    if (okResults.length) {
      const verb = mode === 'draft' ? 'DRAFT (inbox TikTok)' : mode === 'schedule' ? 'SCHEDULED ' + mytLabel(scheduleAt) : 'PUBLISH NOW';
      next.notes = (current.notes ? current.notes + '\n' : '') + 'Repliz ' + verb + ': ' + okResults.map((r) => r.target + ' @' + r.accountUsername).join(' + ') + ' (' + mytNow().date + ' ' + mytNow().time + ' MYT).';
      next.updatedAt = now;
    }
    return next;
  });

  const failed = results.filter((r) => !r.ok);
  return json({
    success: okResults.length > 0,
    mode,
    provider: PROVIDER,
    scheduleAt,
    status: saved?.status || post.status,
    results,
    ...(failed.length && !okResults.length ? { error: 'publish_failed', message: 'Repliz tolak: ' + failed.map((r) => r.error).join(' | ') } : {}),
  }, okResults.length ? 200 : 502);
}
