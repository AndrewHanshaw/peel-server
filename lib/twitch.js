import { setTimeout as sleep } from 'node:timers/promises';

export class TwitchError extends Error {
  constructor(status, retryAfter) {
    super(`Twitch lookup failed (${status})`);
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

export function createTwitch({ env = process.env, request = fetch, wait = sleep } = {}) {
  let token, pending;
  async function call(url, init, operation) {
    for (let attempt = 0; ; attempt++) {
      let response;
      try {
        response = await request(url, { ...init, signal: AbortSignal.timeout(3500) });
      } catch {
        console.error('twitch_network_error', operation);
        throw new TwitchError(503);
      }
      console.info('twitch_response', operation, response.status);
      if (response.ok) {
        try { return await response.json(); } catch { throw new TwitchError(503); }
      }
      await response.body?.cancel();
      if (response.status !== 429) throw new TwitchError(response.status === 401 ? 401 : 503);
      const delay = Math.max(250 * 2 ** attempt,
        Number(response.headers.get('retry-after')) * 1000,
        Number(response.headers.get('ratelimit-reset')) * 1000 - Date.now());
      if (!Number.isFinite(delay) || delay > 1000 || attempt >= 2) {
        throw new TwitchError(429, Number.isFinite(delay) ? Math.ceil(delay / 1000) : 60);
      }
      await wait(delay);
    }
  }

  async function mint() {
    if (!env.TWITCH_CLIENT_ID || !env.TWITCH_CLIENT_SECRET) throw new Error('Twitch credentials missing');
    const data = await call('https://id.twitch.tv/oauth2/token', {
      method: 'POST', body: new URLSearchParams({ client_id: env.TWITCH_CLIENT_ID,
        client_secret: env.TWITCH_CLIENT_SECRET, grant_type: 'client_credentials' })
    }, 'oauth');
    if (!data?.access_token || !(data.expires_in > 0)) throw new TwitchError(503);
    return { value: data.access_token, expires: Date.now() + data.expires_in * 1000 };
  }

  return async function lookup(name) {
    for (let attempt = 0; ; attempt++) {
      if (!token || token.expires <= Date.now() + 60000) {
        pending ??= mint().finally(() => { pending = undefined; });
        token = await pending;
      }
      const used = token;
      try {
        const result = await call(`https://api.twitch.tv/helix/users?${new URLSearchParams({ login: name })}`,
          { headers: { 'Client-ID': env.TWITCH_CLIENT_ID, Authorization: `Bearer ${used.value}` } }, 'users');
        if (!Array.isArray(result?.data)) throw new TwitchError(503);
        if (!result.data.length) return null;
        const user = result.data[0];
        if (typeof user?.id !== 'string' || !/^\d{1,50}$/.test(user.id) || user.login !== name) throw new TwitchError(503);
        return user;
      } catch (error) {
        if (!(error instanceof TwitchError) || error.status !== 401) throw error;
        if (token === used) token = undefined;
        if (attempt) throw new TwitchError(503);
      }
    }
  };
}
