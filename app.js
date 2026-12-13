import { createHash, timingSafeEqual } from 'node:crypto';
import express from 'express';
import { createStore } from './lib/store.js';
import { createTwitch, TwitchError } from './lib/twitch.js';

const invalid = { error: 'Invalid or missing channel name' };
const failed = { error: 'Failed to resolve channel' };
const digest = value => createHash('sha256').update(value).digest();

function login(value) {
  const name = typeof value === 'string' && value.trim();
  return name && /^[A-Za-z0-9_]{1,25}$/.test(name) ? name.toLowerCase() : null;
}

function throttled(res, seconds) {
  return res.set('Retry-After', String(seconds)).status(429).json({ error: 'Too many requests' });
}

export function createApp({ store = createStore(), lookup = createTwitch(), env = process.env } = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.get('/health', (_req, res) => res.json({ status: 'ok' }));

  const resolve = '/api/channels/resolve';
  app.all(resolve, (req, res, next) => {
    if (req.method === 'DELETE') return next();
    res.set('Cache-Control', 'no-store').vary('Origin');
    if (env.CORS_ORIGIN && req.get('Origin') === env.CORS_ORIGIN) {
      res.set({ 'Access-Control-Allow-Origin': env.CORS_ORIGIN, 'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type' });
    }
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    if (req.method !== 'POST') return res.set('Allow', 'POST, OPTIONS').status(405).json({ error: 'Method not allowed' });
    const start = Date.now();
    res.on('finish', () => console.info('resolve', {
      name: res.locals.name, cache: res.locals.cache, status: res.statusCode, ms: Date.now() - start
    }));
    next();
  });

  app.post(resolve, express.json({ limit: '2kb' }), async (req, res) => {
    const name = login(req.body?.name ?? req.query.name);
    if (!name) return res.status(400).json(invalid);
    res.locals.name = name;
    const ip = (env.VERCEL === '1' && req.get('x-vercel-forwarded-for')) || req.socket.remoteAddress;
    const ipDelay = await store.limit(`ip:${digest(ip).toString('hex')}`, 100);
    if (ipDelay) return throttled(res, ipDelay);

    async function serveCached() {
      const row = await store.cached(name);
      if (!row) return false;
      res.locals.cache = 'hit';
      res.json({ ...row, cached: true });
      return true;
    }
    if (await serveCached()) return;
    res.locals.cache = 'miss';
    const delay = await store.limit(`channel:${name}`, 1);
    if (delay) {
      if (!(await serveCached())) throttled(res, delay);
      return;
    }
    let user;
    try {
      user = await lookup(name);
    } catch (error) {
      if (!(error instanceof TwitchError)) throw error;
      if (await serveCached()) return;
      if (error.status === 429) return throttled(res, error.retryAfter);
      return res.status(503).json(failed);
    }
    if (!user) return res.status(404).json({ error: 'Channel not found', name });
    const start = Date.now();
    const row = await store.save(user);
    console.info('cache_store', { ms: Date.now() - start });
    return res.json({ ...row, cached: false });
  });

  app.delete('/api/channels/:name', async (req, res) => {
    if (!env.ADMIN_TOKEN) return res.status(404).json({ error: 'Not found' });
    if (!timingSafeEqual(digest(req.get('Authorization') ?? ''), digest(`Bearer ${env.ADMIN_TOKEN}`))) {
      return res.sendStatus(401);
    }
    const name = login(req.params.name);
    if (!name) return res.status(400).json(invalid);
    if (!(await store.remove(name))) return res.status(404).json({ error: 'Channel not found', name });
    return res.sendStatus(204);
  });

  app.use((err, _req, res, next) => {
    if (res.headersSent) return next(err);
    if (err.type === 'entity.parse.failed') return res.status(400).json(invalid);
    if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Request body too large' });
    console.error('request_error', { type: err.name, code: err.code });
    return res.status(500).json(failed);
  });
  return app;
}

export default createApp();
