import test from 'node:test';
import assert from 'node:assert/strict';
import { onRequest } from '../functions/api/social-publish.js';
import { redactError } from '../functions/_lib/redact-error.js';

function kvStore(seed = {}) {
  const values = new Map(Object.entries(seed));
  return {
    values,
    async get(key, options = {}) {
      const raw = values.get(key);
      if (raw == null) return null;
      if (options && options.type === 'json') {
        try { return JSON.parse(raw); } catch { return null; }
      }
      return raw;
    },
    async put(key, value) { values.set(key, typeof value === 'string' ? value : JSON.stringify(value)); },
    async delete(key) { values.delete(key); },
  };
}

// Repliz /public/account response (filtered server side by types[]; the client filters again).
const ACCOUNTS = {
  docs: [
    { _id: 'tt-1', type: 'tiktok', username: 'mhamiddi', name: 'Middi', isConnected: true },
    { _id: 'tt-2', type: 'tiktok', username: 'middi_bercerita', name: 'Middi Bercerita', isConnected: true },
    { _id: 'yt-1', type: 'youtube', username: '@hamiddi_jomdigital', name: 'Hamiddi', isConnected: true },
    { _id: 'fb-client', type: 'facebook', username: 'klinik', name: 'Klinik', isConnected: true },
    { _id: 'tt-off', type: 'tiktok', username: 'lama', name: 'Lama', isConnected: false },
  ],
  totalPages: 1,
  hasNextPage: false,
};

const ENV_KEYS = { REPLIZ_ACCESS_KEY: 'access-key-123', REPLIZ_SECRET_KEY: 'secret-key-456' };

function stubFetch(handler) {
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    const parsed = new URL(url);
    assert.equal(parsed.host, 'api.repliz.com', 'only Repliz may be called');
    const entry = {
      path: parsed.pathname.replace('/public', ''),
      query: parsed.searchParams,
      method: options.method || 'GET',
      body: options.body ? JSON.parse(options.body) : null,
      headers: options.headers || {},
    };
    calls.push(entry);
    const result = handler(entry) || {};
    const status = result.status || 200;
    return { ok: status < 400, status, json: async () => result.body || {} };
  };
  return calls;
}

function defaultHandler(extra = () => null) {
  return (call) => {
    const custom = extra(call);
    if (custom) return custom;
    if (call.path === '/account') return { body: ACCOUNTS };
    if (call.path === '/schedule' && call.method === 'POST') return { status: 201, body: { scheduleId: 'sch-' + call.body.accountId } };
    return { status: 404, body: { message: 'not found' } };
  };
}

function postRecord(extra = {}) {
  return { id: 'p1', title: 'Tajuk video', caption: 'Skrip TikTok.', postCaption: 'Caption TikTok.', status: 'approved', platform: 'tiktok', ...extra };
}

function env(kv, extra = {}) {
  return { JOM_API_TOKEN: 't', JOM_CONTENT: kv, ...ENV_KEYS, ...extra };
}

function postReq(query, body) {
  return new Request('https://x.com/api/social-publish?' + query, { method: 'POST', body: JSON.stringify(body) });
}

const VIDEO = { mediaUrl: 'https://media.example.com/v.mp4', mediaType: 'video' };

async function storedPost(kv) {
  return JSON.parse(kv.values.get('posts'))[0];
}

test('reports itself unconfigured without Repliz keys', async () => {
  const res = await onRequest({ request: new Request('https://x.com/api/social-publish'), env: { JOM_API_TOKEN: 't', JOM_CONTENT: kvStore() } });
  const data = await res.json();
  assert.equal(data.configured, false);
  assert.equal(data.provider, 'repliz');
  assert.deepEqual(data.accounts, []);
});

test('lists only connected TikTok and YouTube accounts with Basic auth', async () => {
  const calls = stubFetch(defaultHandler());
  const res = await onRequest({ request: new Request('https://x.com/api/social-publish'), env: env(kvStore()) });
  const data = await res.json();
  assert.equal(data.configured, true);
  assert.deepEqual(data.accounts.map((a) => a.id), ['tt-1', 'tt-2', 'yt-1']);
  assert.equal(calls[0].headers.Authorization, 'Basic ' + btoa('access-key-123:secret-key-456'));
  assert.deepEqual(calls[0].query.getAll('types[]'), ['tiktok', 'youtube']);
});

test('rejects a post without a media url', async () => {
  stubFetch(defaultHandler());
  const kv = kvStore({ posts: JSON.stringify([postRecord()]) });
  const res = await onRequest({ request: postReq('id=p1', { accounts: [{ platform: 'tiktok', accountId: 'tt-1' }], mediaUrl: '' }), env: env(kv) });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, 'media_required');
});

test('asks which account when a platform has several and none was picked', async () => {
  const calls = stubFetch(defaultHandler());
  const kv = kvStore({ posts: JSON.stringify([postRecord()]) });
  const res = await onRequest({ request: postReq('id=p1', { targets: ['tiktok'], ...VIDEO }), env: env(kv) });
  assert.equal(res.status, 400);
  const data = await res.json();
  assert.equal(data.error, 'account_required');
  assert.equal(calls.filter((c) => c.path === '/schedule').length, 0);
});

test('rejects an account that is not a connected TikTok/YouTube account', async () => {
  const calls = stubFetch(defaultHandler());
  const kv = kvStore({ posts: JSON.stringify([postRecord()]) });
  const res = await onRequest({ request: postReq('id=p1', { accounts: [{ platform: 'tiktok', accountId: 'fb-client' }], ...VIDEO }), env: env(kv) });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, 'account_missing');
  assert.equal(calls.filter((c) => c.path === '/schedule').length, 0);
});

test('post now creates one Repliz schedule per chosen account and records it', async () => {
  const calls = stubFetch(defaultHandler());
  const kv = kvStore({ posts: JSON.stringify([postRecord()]) });
  const before = Date.now();
  const res = await onRequest({
    request: postReq('id=p1', {
      caption: 'Caption TikTok.',
      accounts: [{ platform: 'tiktok', accountId: 'tt-2' }, { platform: 'youtube', accountId: 'yt-1' }],
      ...VIDEO,
    }),
    env: env(kv),
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.success, true);
  const creates = calls.filter((c) => c.path === '/schedule' && c.method === 'POST');
  assert.deepEqual(creates.map((c) => c.body.accountId), ['tt-2', 'yt-1']);
  assert.equal(creates[0].body.description, 'Caption TikTok.');
  assert.equal(creates[0].body.type, 'video');
  assert.deepEqual(creates[0].body.medias, [{ type: 'video', url: 'https://media.example.com/v.mp4' }]);
  assert.equal(creates[1].body.title, 'Tajuk video');
  assert.ok(Date.parse(creates[0].body.scheduleAt) >= before - 1000);
  assert.equal(creates[0].body.additionalInfo, undefined);

  const saved = await storedPost(kv);
  assert.equal(saved.status, 'publishing');
  assert.deepEqual(saved.socialPublications.map((i) => [i.target, i.accountId, i.id, i.status]), [
    ['tiktok', 'tt-2', 'sch-tt-2', 'publishing'],
    ['youtube', 'yt-1', 'sch-yt-1', 'publishing'],
  ]);
  assert.equal(saved.publications.length, 2);
  assert.match(saved.notes, /Repliz PUBLISH NOW: tiktok @middi_bercerita \+ youtube @@hamiddi_jomdigital/);
  assert.equal(JSON.parse(kv.values.get('repliz_publish:p1:tt-2')).state, 'publishing');
});

test('a repeat click for the same account is blocked and makes no second schedule', async () => {
  const calls = stubFetch(defaultHandler());
  const kv = kvStore({ posts: JSON.stringify([postRecord()]) });
  const body = { accounts: [{ platform: 'tiktok', accountId: 'tt-1' }], ...VIDEO };
  const first = await onRequest({ request: postReq('id=p1', body), env: env(kv) });
  assert.equal(first.status, 200);
  const second = await onRequest({ request: postReq('id=p1', body), env: env(kv) });
  assert.equal(second.status, 409);
  assert.equal((await second.json()).error, 'already_posted');
  assert.equal(calls.filter((c) => c.path === '/schedule' && c.method === 'POST').length, 1);
});

test('an in-flight lock blocks a parallel request', async () => {
  const calls = stubFetch(defaultHandler());
  const kv = kvStore({ posts: JSON.stringify([postRecord()]), 'repliz_publish:p1:tt-1': JSON.stringify({ state: 'creating' }) });
  const res = await onRequest({ request: postReq('id=p1', { accounts: [{ platform: 'tiktok', accountId: 'tt-1' }], ...VIDEO }), env: env(kv) });
  assert.equal(res.status, 409);
  assert.equal((await res.json()).error, 'in_progress');
  assert.equal(calls.filter((c) => c.path === '/schedule').length, 0);
});

test('a legacy Zernio publication for the platform blocks a new TikTok post', async () => {
  const calls = stubFetch(defaultHandler());
  const legacy = postRecord({ status: 'posted', socialPublications: [{ target: 'tiktok', id: 'zp1', status: 'published', url: 'https://tiktok.com/x' }] });
  const kv = kvStore({ posts: JSON.stringify([legacy]) });
  const res = await onRequest({ request: postReq('id=p1', { accounts: [{ platform: 'tiktok', accountId: 'tt-1' }], ...VIDEO }), env: env(kv) });
  assert.equal(res.status, 409);
  assert.equal(calls.filter((c) => c.path === '/schedule').length, 0);
});

test('schedule mode needs a future time and sets the post to scheduled', async () => {
  const calls = stubFetch(defaultHandler());
  const kv = kvStore({ posts: JSON.stringify([postRecord()]) });
  const past = await onRequest({ request: postReq('id=p1', { mode: 'schedule', scheduleAt: new Date(Date.now() - 60000).toISOString(), accounts: [{ platform: 'tiktok', accountId: 'tt-1' }], ...VIDEO }), env: env(kv) });
  assert.equal(past.status, 400);
  assert.equal((await past.json()).error, 'schedule_past');

  const at = '2099-01-02T21:00:00+08:00';
  const res = await onRequest({ request: postReq('id=p1', { mode: 'schedule', scheduleAt: at, accounts: [{ platform: 'tiktok', accountId: 'tt-1' }], ...VIDEO }), env: env(kv) });
  // Beyond 365 days is refused.
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, 'schedule_too_far');

  const soon = new Date(Date.now() + 3 * 24 * 3600 * 1000).toISOString();
  const ok = await onRequest({ request: postReq('id=p1', { mode: 'schedule', scheduleAt: soon, accounts: [{ platform: 'tiktok', accountId: 'tt-1' }], ...VIDEO }), env: env(kv) });
  assert.equal(ok.status, 200);
  const create = calls.find((c) => c.path === '/schedule' && c.method === 'POST');
  assert.equal(create.body.scheduleAt, soon);
  const saved = await storedPost(kv);
  assert.equal(saved.status, 'scheduled');
  assert.equal(saved.socialPublications[0].status, 'pending');
  assert.equal(JSON.parse(kv.values.get('repliz_publish:p1:tt-1')).state, 'scheduled');

  const again = await onRequest({ request: postReq('id=p1', { mode: 'schedule', scheduleAt: soon, accounts: [{ platform: 'tiktok', accountId: 'tt-1' }], ...VIDEO }), env: env(kv) });
  assert.equal(again.status, 409);
  assert.equal((await again.json()).error, 'already_scheduled');
});

test('draft mode is TikTok only and goes to the TikTok inbox', async () => {
  const calls = stubFetch(defaultHandler());
  const kv = kvStore({ posts: JSON.stringify([postRecord()]) });
  const yt = await onRequest({ request: postReq('id=p1', { mode: 'draft', accounts: [{ platform: 'youtube', accountId: 'yt-1' }], ...VIDEO }), env: env(kv) });
  assert.equal(yt.status, 400);
  assert.equal((await yt.json()).error, 'draft_unsupported');
  const res = await onRequest({ request: postReq('id=p1', { mode: 'draft', accounts: [{ platform: 'tiktok', accountId: 'tt-1' }], ...VIDEO }), env: env(kv) });
  assert.equal(res.status, 200);
  const create = calls.find((c) => c.path === '/schedule' && c.method === 'POST');
  assert.deepEqual(create.body.additionalInfo, { isDraft: true });
  const saved = await storedPost(kv);
  assert.equal(saved.status, 'approved');
  assert.equal(saved.socialPublications, undefined);
  assert.match(saved.notes, /DRAFT/);
});

test('carousel goes to TikTok as an album and YouTube is refused', async () => {
  const calls = stubFetch(defaultHandler());
  const kv = kvStore({ posts: JSON.stringify([postRecord()]) });
  const images = ['https://m.example.com/1.png', 'https://m.example.com/2.png'];
  const yt = await onRequest({ request: postReq('id=p1', { mediaType: 'carousel', carouselImages: images, accounts: [{ platform: 'youtube', accountId: 'yt-1' }] }), env: env(kv) });
  assert.equal(yt.status, 400);
  const res = await onRequest({ request: postReq('id=p1', { mediaType: 'carousel', carouselImages: images, accounts: [{ platform: 'tiktok', accountId: 'tt-1' }] }), env: env(kv) });
  assert.equal(res.status, 200);
  const create = calls.find((c) => c.path === '/schedule' && c.method === 'POST');
  assert.equal(create.body.type, 'album');
  assert.equal(create.body.medias.length, 2);
});

test('a Repliz error marks the account failed and redacts the keys', async () => {
  stubFetch(defaultHandler((call) => (call.path === '/schedule' && call.method === 'POST' ? { status: 400, body: { message: 'bad secret-key-456' } } : null)));
  const kv = kvStore({ posts: JSON.stringify([postRecord()]) });
  const res = await onRequest({ request: postReq('id=p1', { accounts: [{ platform: 'tiktok', accountId: 'tt-1' }], ...VIDEO }), env: env(kv) });
  assert.equal(res.status, 502);
  const data = await res.json();
  assert.equal(data.error, 'publish_failed');
  assert.doesNotMatch(JSON.stringify(data), /secret-key-456/);
  assert.equal(JSON.parse(kv.values.get('repliz_publish:p1:tt-1')).state, 'failed');
  // A failed attempt may be retried.
  stubFetch(defaultHandler());
  const retry = await onRequest({ request: postReq('id=p1', { accounts: [{ platform: 'tiktok', accountId: 'tt-1' }], ...VIDEO }), env: env(kv) });
  assert.equal(retry.status, 200);
});

test('a missing schedule id needs reconciliation and blocks retries', async () => {
  stubFetch(defaultHandler((call) => (call.path === '/schedule' && call.method === 'POST' ? { status: 201, body: {} } : null)));
  const kv = kvStore({ posts: JSON.stringify([postRecord()]) });
  const res = await onRequest({ request: postReq('id=p1', { accounts: [{ platform: 'tiktok', accountId: 'tt-1' }], ...VIDEO }), env: env(kv) });
  assert.equal(res.status, 502);
  assert.equal((await storedPost(kv)).status, 'reconciliation_required');
  const again = await onRequest({ request: postReq('id=p1', { accounts: [{ platform: 'tiktok', accountId: 'tt-1' }], ...VIDEO }), env: env(kv) });
  assert.equal(again.status, 409);
  assert.equal((await again.json()).error, 'reconciliation_required');
});

test('rejects a stale caption from an old tab', async () => {
  const calls = stubFetch(defaultHandler());
  const kv = kvStore({ posts: JSON.stringify([postRecord()]) });
  const res = await onRequest({ request: postReq('id=p1', { caption: 'lama', accounts: [{ platform: 'tiktok', accountId: 'tt-1' }], ...VIDEO }), env: env(kv) });
  assert.equal(res.status, 409);
  assert.equal(calls.length, 0);
});

test('sync pulls Repliz status and moves a scheduled post to posted', async () => {
  const soon = new Date(Date.now() + 3600 * 1000).toISOString();
  stubFetch(defaultHandler());
  const kv = kvStore({ posts: JSON.stringify([postRecord()]) });
  await onRequest({ request: postReq('id=p1', { mode: 'schedule', scheduleAt: soon, accounts: [{ platform: 'tiktok', accountId: 'tt-1' }, { platform: 'youtube', accountId: 'yt-1' }], ...VIDEO }), env: env(kv) });
  assert.equal((await storedPost(kv)).status, 'scheduled');

  stubFetch((call) => {
    if (call.path === '/schedule/sch-tt-1') return { body: { _id: 'sch-tt-1', status: 'success', postId: '7400', postUrl: 'https://www.tiktok.com/@mhamiddi/video/7400' } };
    if (call.path === '/schedule/sch-yt-1') return { body: { _id: 'sch-yt-1', status: 'process' } };
    return { status: 404, body: {} };
  });
  let res = await onRequest({ request: postReq('id=p1&action=sync', {}), env: env(kv) });
  let data = await res.json();
  assert.equal(data.checked, 2);
  let saved = await storedPost(kv);
  assert.equal(saved.status, 'publishing');
  assert.equal(saved.socialPublications[0].url, 'https://www.tiktok.com/@mhamiddi/video/7400');

  stubFetch((call) => (call.path === '/schedule/sch-yt-1' ? { body: { _id: 'sch-yt-1', status: 'success', postId: 'abc' } } : { status: 500 }));
  res = await onRequest({ request: postReq('id=p1&action=sync', {}), env: env(kv) });
  data = await res.json();
  assert.equal(data.checked, 1);
  saved = await storedPost(kv);
  assert.equal(saved.status, 'posted');
  assert.ok(saved.publications.every((p) => p.status === 'published'));
  assert.equal(JSON.parse(kv.values.get('repliz_publish:p1:yt-1')).state, 'published');
});

test('sync marks a failed schedule and the post partial', async () => {
  stubFetch(defaultHandler());
  const kv = kvStore({ posts: JSON.stringify([postRecord()]) });
  await onRequest({ request: postReq('id=p1', { accounts: [{ platform: 'tiktok', accountId: 'tt-1' }, { platform: 'youtube', accountId: 'yt-1' }], ...VIDEO }), env: env(kv) });
  stubFetch((call) => (call.path === '/schedule/sch-tt-1'
    ? { body: { _id: 'sch-tt-1', status: 'success', postId: '1' } }
    : { body: { _id: 'sch-yt-1', status: 'error', errorMessage: 'quota exceeded' } }));
  await onRequest({ request: postReq('id=p1&action=sync', {}), env: env(kv) });
  const saved = await storedPost(kv);
  assert.equal(saved.status, 'partial');
  assert.equal(saved.socialPublications[1].error, 'quota exceeded');
});

test('cancel removes only a pending schedule and restores the post status', async () => {
  const soon = new Date(Date.now() + 3600 * 1000).toISOString();
  stubFetch(defaultHandler());
  const kv = kvStore({ posts: JSON.stringify([postRecord()]) });
  await onRequest({ request: postReq('id=p1', { mode: 'schedule', scheduleAt: soon, accounts: [{ platform: 'tiktok', accountId: 'tt-1' }], ...VIDEO }), env: env(kv) });

  const busy = stubFetch((call) => (call.path === '/schedule/sch-tt-1' && call.method === 'GET' ? { body: { _id: 'sch-tt-1', status: 'process' } } : { status: 204 }));
  let res = await onRequest({ request: postReq('id=p1&action=cancel', { accountId: 'tt-1' }), env: env(kv) });
  assert.equal(res.status, 409);
  assert.equal(busy.filter((c) => c.method === 'DELETE').length, 0);

  const calls = stubFetch((call) => (call.method === 'GET' ? { body: { _id: 'sch-tt-1', status: 'pending' } } : { status: 204 }));
  res = await onRequest({ request: postReq('id=p1&action=cancel', { accountId: 'tt-1' }), env: env(kv) });
  assert.equal(res.status, 200);
  assert.deepEqual(calls.map((c) => c.method + ' ' + c.path), ['GET /schedule/sch-tt-1', 'DELETE /schedule/sch-tt-1']);
  const saved = await storedPost(kv);
  assert.equal(saved.status, 'approved');
  assert.equal(saved.socialPublications[0].error, 'Jadual dibatalkan');
  assert.equal(kv.values.has('repliz_publish:p1:tt-1'), false);

  // After a cancel the account can be scheduled again.
  stubFetch(defaultHandler());
  res = await onRequest({ request: postReq('id=p1', { mode: 'schedule', scheduleAt: soon, accounts: [{ platform: 'tiktok', accountId: 'tt-1' }], ...VIDEO }), env: env(kv) });
  assert.equal(res.status, 200);
});

test('writes are refused while the API lock is off', async () => {
  const calls = stubFetch(defaultHandler());
  const kv = kvStore({ posts: JSON.stringify([postRecord()]) });
  const res = await onRequest({ request: postReq('id=p1', { accounts: [{ platform: 'tiktok', accountId: 'tt-1' }], ...VIDEO }), env: { JOM_CONTENT: kv, ...ENV_KEYS } });
  assert.equal(res.status, 403);
  assert.equal(calls.length, 0);
});

test('redactError hides the Repliz keys', () => {
  assert.equal(redactError(new Error('x access-key-123 y secret-key-456'), ENV_KEYS), 'x [redacted] y [redacted]');
});
