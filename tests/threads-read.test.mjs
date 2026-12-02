import test from 'node:test';
import assert from 'node:assert/strict';
import { onRequest, ACTIONS } from '../functions/api/threads-read.js';

function kvStore(seed = {}) {
  const values = new Map(Object.entries(seed));
  return {
    async get(key, options = {}) {
      const raw = values.get(key);
      if (raw == null) return null;
      return options.type === 'json' ? JSON.parse(raw) : raw;
    },
    async put(key, value) { values.set(key, typeof value === 'string' ? value : JSON.stringify(value)); },
  };
}

const env = () => ({
  HERA_THREADS_SEARCH_TOKEN: 'hera-token',
  THREADS_API_BASE: 'https://graph.threads.net/v1.0',
  JOM_CONTENT: kvStore({ threads_accounts: JSON.stringify([{ id: 't1', userId: '999', username: 'hamiddi_', token: 'thread-token', refreshedAt: new Date().toISOString(), isDefault: true }]) }),
});

const ask = (qs, auth = 'Bearer hera-token', method = 'GET') =>
  onRequest({ request: new Request(`https://x.com/api/threads-read?${qs}`, { method, headers: auth ? { Authorization: auth } : {} }), env: env() });

test('my_posts reads /me/threads, keeps the cursor and never returns the token or paging URLs', async () => {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: new URL(String(url)), method: init?.method });
    return new Response(JSON.stringify({
      data: [{ id: '1', text: 'hi', permalink: 'https://www.threads.com/@hamiddi_/post/x' }],
      paging: { cursors: { after: 'C1' }, next: 'https://graph.threads.net/v1.0/me/threads?access_token=thread-token&after=C1' },
    }), { status: 200 });
  };
  const res = await ask('action=my_posts&limit=5');
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(calls[0].method, 'GET');
  assert.equal(calls[0].url.pathname, '/v1.0/me/threads');
  assert.equal(calls[0].url.searchParams.get('limit'), '5');
  assert.equal(body.data[0].id, '1');
  assert.deepEqual(body.paging, { after: 'C1', has_next: true });
  assert.equal(JSON.stringify(body).includes('thread-token'), false);
});

test('every action issues GET only, and the action list has no write verbs', async () => {
  const methods = new Set();
  globalThis.fetch = async (_url, init) => { methods.add(init?.method); return new Response('{"data":[]}', { status: 200 }); };
  for (const action of ACTIONS) {
    const extra = ['post', 'post_insights', 'replies'].includes(action) ? '&id=123' : ['profile', 'profile_posts'].includes(action) ? '&username=someone' : '';
    const res = await ask(`action=${action}${extra}`);
    assert.equal(res.status, 200, action);
  }
  assert.deepEqual([...methods], ['GET']);
  assert.deepEqual([...ACTIONS].sort(), ['account_insights', 'me', 'mentions', 'my_posts', 'post', 'post_insights', 'profile', 'profile_posts', 'publishing_limit', 'replies']);
});

test('rejects bad auth, POST, unknown actions and malformed ids', async () => {
  assert.equal((await ask('action=me', '')).status, 401);
  assert.equal((await ask('action=me', 'Bearer nope')).status, 401);
  assert.equal((await ask('action=me', 'Bearer hera-token', 'POST')).status, 405);
  assert.equal((await ask('action=publish')).status, 400);
  assert.equal((await ask('action=post&id=../me')).status, 400);
  assert.equal((await ask('action=profile&username=a%20b')).status, 400);
});

test('provider errors come back redacted, permission errors as 403 with a hint', async () => {
  globalThis.fetch = async () => new Response(JSON.stringify({ error: { code: 10, message: 'Application does not have permission for this action access_token=thread-token' } }), { status: 400 });
  const res = await ask('action=profile&username=zuck');
  const body = await res.json();
  assert.equal(res.status, 403);
  assert.match(body.hint, /threads_profile_discovery/);
  assert.equal(JSON.stringify(body).includes('thread-token'), false);
  globalThis.fetch = async () => new Response(JSON.stringify({ error: { code: 1, message: 'boom' } }), { status: 500 });
  assert.equal((await ask('action=mentions')).status, 424);
});
