import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { createApp } from '../app.js';
import { createStore } from '../lib/store.js';
import { createTwitch, TwitchError } from '../lib/twitch.js';
import { createKick, KickError } from '../lib/kick.js';

async function serve(t, options) {
  const server = createApp(options).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    post: (name, platform) => fetch(`${base}/api/channels/resolve`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, platform })
    })
  };
}

test('health and invalid inputs do not require a database or Twitch', async t => {
  const { base, post } = await serve(t, { store: {}, env: {} });
  assert.deepEqual(await (await fetch(`${base}/health`)).json(), { status: 'ok' });
  for (const value of [undefined, [], '  ', 'a'.repeat(26), 'gray fruit']) {
    const r = await post(value);
    assert.equal(r.status, 400);
    assert.deepEqual(await r.json(), { error: 'Invalid or missing channel name' });
  }
});

test('channel deletion is unavailable even with an admin token', async t => {
  const cached = { name: 'peel', id: '18', resolvedAt: '2026-01-01T00:00:00.000Z' };
  const { base, post } = await serve(t, {
    env: { ADMIN_TOKEN: 'test-only' },
    store: { limit: async () => 0, cached: async () => cached }
  });
  for (const suffix of ['', '?platform=kick']) {
    const response = await fetch(`${base}/api/channels/peel${suffix}`, {
      method: 'DELETE', headers: { Authorization: 'Bearer test-only' }
    });
    assert.equal(response.status, 404);
  }
  assert.equal((await fetch(`${base}/api/channels/resolve`, { method: 'DELETE' })).status, 405);
  assert.deepEqual(await (await post('peel')).json(), { ...cached, cached: true });
  assert.deepEqual(await (await post('peel', 'kick')).json(), { ...cached, platform: 'kick', cached: true });
});

test('upstream failures recheck the cache; only genuine misses become 404', async t => {
  let error = new TwitchError(503), fallback;
  let reads = 0;
  const { post } = await serve(t, {
    store: { limit: async () => 0, cached: async () => (++reads % 2 === 0 ? fallback : null) },
    lookup: async () => { throw error; }
  });
  assert.equal((await post('peel')).status, 503);
  error = new TwitchError(429, 42);
  const limited = await post('peel');
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('retry-after'), '42');
  fallback = { name: 'peel', id: '18', resolvedAt: new Date().toISOString() };
  assert.deepEqual(await (await post('peel')).json(), { ...fallback, cached: true });
});

test('Helix renews rejected tokens once, backs off on 429 and reuses the replacement', async () => {
  const responses = [
    { access_token: 'old', expires_in: 3600 }, 401, { access_token: 'new', expires_in: 3600 },
    429, 429, { data: [{ id: '123', login: 'grayfruit' }] }, { data: [] }
  ];
  const tokens = [], waits = [];
  const lookup = createTwitch({
    env: { TWITCH_CLIENT_ID: 'test', TWITCH_CLIENT_SECRET: 'test' },
    request: async (_url, init) => {
      if (init.headers) tokens.push(init.headers.Authorization);
      const item = responses.shift();
      return typeof item === 'number' ? new Response(null, { status: item }) : Response.json(item);
    },
    wait: ms => waits.push(ms)
  });
  assert.equal((await lookup('grayfruit')).id, '123');
  assert.equal(await lookup('missing'), null);
  assert.deepEqual(waits, [250, 500]);
  assert.deepEqual(tokens, ['Bearer old', 'Bearer new', 'Bearer new', 'Bearer new', 'Bearer new']);
});

test('Kick and Twitch names resolve and cache independently', async t => {
  const rows = new Map(), limits = [];
  const store = {
    limit: async key => { limits.push(key); return 0; },
    cached: async (name, platform) => rows.get(`${platform}:${name}`),
    save: async (user, platform) => {
      const row = { id: user.id, name: user.login, resolvedAt: '2026-01-01T00:00:00.000Z' };
      rows.set(`${platform}:${user.login}`, row);
      return row;
    }
  };
  const { base } = await serve(t, {
    store,
    lookup: async name => ({ id: '1', login: name }),
    kickLookup: async name => ({ id: '2', login: name })
  });
  const post = (name, platform) => fetch(`${base}/api/channels/resolve`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, platform })
  });

  assert.equal((await (await post('SameName')).json()).id, '1');
  const kick = await (await post('SAMENAME', 'kick')).json();
  assert.equal(kick.id, '2');
  assert.equal(kick.platform, 'kick');
  assert.equal((await (await post('samename', 'kick')).json()).cached, true);
  assert.ok(limits.includes('channel:samename'));
  assert.ok(limits.includes('channel:kick:samename'));
  assert.equal((await post('name', 'unknown')).status, 400);
});

test('Kick resolves a slug to the broadcaster user ID and renews rejected tokens', async () => {
  const responses = [
    { access_token: 'old', expires_in: 3600 }, 401, { access_token: 'new', expires_in: 3600 },
    { data: [{ broadcaster_user_id: 676, slug: 'xqc' }] }, { data: [] }
  ];
  const urls = [], tokens = [];
  const lookup = createKick({
    env: { KICK_CLIENT_ID: 'test', KICK_CLIENT_SECRET: 'test' },
    request: async (url, init) => {
      urls.push(url);
      if (init.headers) tokens.push(init.headers.Authorization);
      const item = responses.shift();
      return typeof item === 'number' ? new Response(null, { status: item }) : Response.json(item);
    }
  });
  assert.deepEqual(await lookup('xqc'), { id: '676', login: 'xqc', display_name: 'xqc' });
  assert.equal(await lookup('missing'), null);
  assert.ok(urls.some(url => url === 'https://api.kick.com/public/v1/channels?slug=xqc'));
  assert.deepEqual(tokens, ['Bearer old', 'Bearer new', 'Bearer new']);
});

test('Kick rate limits and invalid IDs surface as errors', async () => {
  const env = { KICK_CLIENT_ID: 'test', KICK_CLIENT_SECRET: 'test' };
  const createLookup = response => createKick({
    env,
    request: async url => url.includes('/oauth/token')
      ? Response.json({ access_token: 'token', expires_in: 3600 })
      : response
  });
  await assert.rejects(createLookup(new Response(null, { status: 429, headers: { 'Retry-After': '12' } }))('name'),
    error => error instanceof KickError && error.status === 429 && error.retryAfter === 12);
  await assert.rejects(createLookup(Response.json({ data: [{ broadcaster_user_id: 9007199254740992, slug: 'name' }] }))('name'),
    error => error instanceof KickError && error.status === 503);
});

test('Postgres-backed HTTP contract and shared quotas', {
  skip: !process.env.TEST_DATABASE_URL && 'set TEST_DATABASE_URL to run with PostgreSQL'
}, async t => {
  const url = new URL(process.env.TEST_DATABASE_URL);
  const db = new pg.Client({ connectionString: url.toString() });
  await db.connect();
  const schema = `test_${randomUUID().replaceAll('-', '')}`;
  await db.query(`CREATE SCHEMA ${schema}`);
  t.after(async () => {
    try { await db.query(`DROP SCHEMA ${schema} CASCADE`); } finally { await db.end(); }
  });
  await db.query(`SET search_path TO ${schema}`);
  await db.query(await readFile(new URL('../schema.sql', import.meta.url), 'utf8'));
  url.searchParams.set('options', `-csearch_path=${schema}`);
  const getUrl = () => url.toString();
  const store = createStore(getUrl);
  let calls = 0;
  const { post } = await serve(t, {
    store, lookup: async name => {
      calls++;
      return name === 'ghost' ? null : { id: '1234567890123456789', login: name, display_name: 'GrayFruit' };
    },
    kickLookup: async name => ({ id: '676', login: name, display_name: 'Kick channel' })
  });
  const first = await post('  GRAYfruit ');
  assert.equal(first.status, 200);
  const data = await first.json();
  assert.ok(Number.isFinite(Date.parse(data.resolvedAt)));
  assert.deepEqual(data, { name: 'grayfruit', id: '1234567890123456789', cached: false, resolvedAt: data.resolvedAt });
  assert.deepEqual(await (await post('grayfruit')).json(), { ...data, cached: true });
  assert.equal(calls, 1);
  const kick = await (await post('grayfruit', 'kick')).json();
  assert.equal(kick.id, '676');
  assert.equal(kick.platform, 'kick');
  assert.equal(kick.cached, false);
  assert.equal((await (await post('grayfruit', 'kick')).json()).cached, true);
  assert.equal((await (await post('grayfruit')).json()).id, '1234567890123456789');
  const { rows: [row] } = await db.query('SELECT display_name, last_used_at >= updated_at AS touched FROM channels');
  assert.deepEqual(row, { display_name: 'GrayFruit', touched: true });
  const missing = await post('ghost');
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { name: 'ghost', error: 'Channel not found' });
  assert.equal((await post('ghost')).status, 429);
  assert.equal(calls, 2);
  const stores = [store, createStore(getUrl)];
  const delays = await Promise.all(Array.from({ length: 101 }, (_, i) => stores[i % 2].limit('ip:quota', 100)));
  assert.equal(delays.filter(d => d === 0).length, 100);
  assert.equal(delays.filter(d => d > 0 && d <= 60).length, 1);
});
