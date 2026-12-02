import test from 'node:test';
import assert from 'node:assert/strict';
import { onRequest, sha256 } from '../functions/api/hera-threads-publish.js';

const PUBLISH_TOKEN = 'p'.repeat(40);

function kvStore(seed = {}) {
  const values = new Map(Object.entries(seed));
  return {
    values,
    async get(key, options = {}) {
      const raw = values.get(key);
      if (raw == null) return null;
      return options.type === 'json' ? JSON.parse(raw) : raw;
    },
    async put(key, value) { values.set(key, typeof value === 'string' ? value : JSON.stringify(value)); },
  };
}

function makeEnv() {
  return {
    HERA_THREADS_PUBLISH_TOKEN: PUBLISH_TOKEN,
    HERA_THREADS_SEARCH_TOKEN: 'read-token-should-not-publish',
    THREADS_API_BASE: 'https://graph.threads.net/v1.0',
    JOM_CONTENT: kvStore({ posts: '[]', threads_accounts: JSON.stringify([{ id: 't1', userId: '999', username: 'hamiddi_', token: 'thread-token', refreshedAt: new Date().toISOString(), isDefault: true }]) }),
  };
}

/** Fake Graph: each publish returns the next id, and readback echoes the text it was given. */
function fakeGraph({ failOnPart = 0, wrongReadback = false } = {}) {
  const calls = [];
  const texts = new Map();
  let container = 0;
  let published = 0;
  const containerText = new Map();
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    const params = init.body ? Object.fromEntries(new URLSearchParams(init.body)) : Object.fromEntries(u.searchParams);
    calls.push({ method: init.method, path: u.pathname, params });
    if (u.pathname.endsWith('/threads') && init.method === 'POST') {
      container += 1;
      if (failOnPart && container === failOnPart) return new Response(JSON.stringify({ error: { code: 1, message: 'boom' } }), { status: 500 });
      containerText.set(`c${container}`, params.text);
      return Response.json({ id: `c${container}` });
    }
    if (u.pathname.endsWith('/threads_publish')) {
      published += 1;
      texts.set(`m${published}`, containerText.get(params.creation_id));
      return Response.json({ id: `m${published}` });
    }
    const id = u.pathname.split('/').pop();
    if (id.startsWith('c')) return Response.json({ status: 'FINISHED' });
    return Response.json({ id, permalink: `https://www.threads.com/@hamiddi_/post/${id}`, text: wrongReadback ? 'other' : texts.get(id) });
  };
  return calls;
}

async function post(env, body, token = PUBLISH_TOKEN) {
  const request = new Request('https://x.com/api/hera-threads-publish', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  const response = await onRequest({ request, env });
  return { status: response.status, body: await response.json() };
}

test('publishes a 2-part chain, threads part 2 under part 1, reads back and registers it', async () => {
  const env = makeEnv();
  const calls = fakeGraph();
  const text = 'Post satu\n---\nPost dua';
  const res = await post(env, { text, sha256: await sha256(text), approvalId: 'appr_1', title: 'Ujian' });
  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.verified, true);
  assert.deepEqual(res.body.ids, ['m1', 'm2']);
  assert.equal(res.body.postedUrl, 'https://www.threads.com/@hamiddi_/post/m1');
  const creates = calls.filter((c) => c.path.endsWith('/threads') && c.method === 'POST');
  assert.equal(creates[0].params.reply_to_id, undefined);
  assert.equal(creates[1].params.reply_to_id, 'm1');
  assert.equal(creates[0].params.text, 'Post satu');
  const posts = JSON.parse(env.JOM_CONTENT.values.get('posts'));
  assert.equal(posts[0].id, 'hera-appr_1');
  assert.equal(posts[0].status, 'posted');
  assert.equal(posts[0].actualContent, text);
  assert.equal(JSON.stringify(res.body).includes('thread-token'), false);
});

test('the same approval can never publish twice', async () => {
  const env = makeEnv();
  fakeGraph();
  const text = 'Sekali sahaja';
  const body = { text, sha256: await sha256(text), approvalId: 'appr_2' };
  assert.equal((await post(env, body)).status, 200);
  const calls = fakeGraph();
  const again = await post(env, body);
  assert.equal(again.status, 409);
  assert.equal(again.body.error, 'already_posted');
  assert.equal(calls.length, 0);
});

test('a failed or partial attempt blocks retries without any Graph call', async () => {
  const env = makeEnv();
  fakeGraph({ failOnPart: 2 });
  const text = 'A\n---\nB';
  const body = { text, sha256: await sha256(text), approvalId: 'appr_3' };
  const first = await post(env, body);
  assert.equal(first.status, 424);
  assert.equal(first.body.error, 'partial');
  assert.deepEqual(first.body.ids, ['m1']);
  const calls = fakeGraph();
  const retry = await post(env, body);
  assert.equal(retry.status, 409);
  assert.equal(retry.body.error, 'reconciliation_required');
  assert.equal(calls.length, 0);
});

test('rejects the read token, a wrong hash, oversize parts and missing approval id before any Graph call', async () => {
  const env = makeEnv();
  const calls = fakeGraph();
  const text = 'Hello';
  const good = await sha256(text);
  assert.equal((await post(env, { text, sha256: good, approvalId: 'a_1234' }, 'read-token-should-not-publish')).status, 401);
  assert.equal((await post(env, { text, sha256: good, approvalId: 'a_1234' }, '')).status, 401);
  assert.equal((await post(env, { text: 'Hello!', sha256: good, approvalId: 'a_1234' })).body.error, 'sha256_mismatch');
  assert.equal((await post(env, { text, sha256: good })).status, 400);
  const long = 'x'.repeat(501);
  assert.equal((await post(env, { text: long, sha256: await sha256(long), approvalId: 'a_1234' })).body.error, 'too_long');
  assert.equal(calls.length, 0);
});

test('readback mismatch is reported as unverified, not success-verified', async () => {
  const env = makeEnv();
  fakeGraph({ wrongReadback: true });
  const text = 'Semak teks';
  const res = await post(env, { text, sha256: await sha256(text), approvalId: 'appr_5' });
  assert.equal(res.status, 200);
  assert.equal(res.body.verified, false);
  assert.deepEqual(res.body.unverifiedParts, [1]);
});

test('a token shorter than 24 characters is treated as not configured', async () => {
  const env = { ...makeEnv(), HERA_THREADS_PUBLISH_TOKEN: 'short' };
  fakeGraph();
  const text = 'x';
  assert.equal((await post(env, { text, sha256: await sha256(text), approvalId: 'a_1234' }, 'short')).status, 401);
});
