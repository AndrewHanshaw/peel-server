export class KickError extends Error {
  constructor(status, retryAfter) {
    super(`Kick lookup failed (${status})`);
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

export function createKick({ env = process.env, request = fetch } = {}) {
  let token, pending;

  async function call(url, init) {
    let response;
    try {
      response = await request(url, { ...init, signal: AbortSignal.timeout(3500) });
    } catch {
      console.error('kick_network_error');
      throw new KickError(503);
    }
    console.info('kick_response', response.status);
    if (!response.ok) {
      const retryAfter = Number(response.headers.get('retry-after'));
      await response.body?.cancel();
      if (response.status === 429) throw new KickError(429, Number.isFinite(retryAfter) && retryAfter > 0 ? Math.ceil(retryAfter) : 60);
      throw new KickError(response.status === 401 ? 401 : 503);
    }
    try {
      return await response.json();
    } catch {
      throw new KickError(503);
    }
  }

  async function mint() {
    if (!env.KICK_CLIENT_ID || !env.KICK_CLIENT_SECRET) {
      console.error('kick_credentials_missing');
      throw new KickError(503);
    }
    const data = await call('https://id.kick.com/oauth/token', {
      method: 'POST',
      body: new URLSearchParams({
        client_id: env.KICK_CLIENT_ID,
        client_secret: env.KICK_CLIENT_SECRET,
        grant_type: 'client_credentials'
      })
    });
    if (typeof data?.access_token !== 'string' || !data.access_token || !(Number(data.expires_in) > 0)) {
      throw new KickError(503);
    }
    return { value: data.access_token, expires: Date.now() + Number(data.expires_in) * 1000 };
  }

  return async function lookup(name) {
    for (let attempt = 0; ; attempt++) {
      if (!token || token.expires <= Date.now() + 60000) {
        pending ??= mint().finally(() => { pending = undefined; });
        token = await pending;
      }
      const used = token;
      try {
        const result = await call(`https://api.kick.com/public/v1/channels?${new URLSearchParams({ slug: name })}`,
          { headers: { Authorization: `Bearer ${used.value}` } });
        if (!Array.isArray(result?.data)) throw new KickError(503);
        if (!result.data.length) return null;
        const channel = result.data[0];
        if (!Number.isSafeInteger(channel?.broadcaster_user_id) || channel.broadcaster_user_id <= 0 ||
            typeof channel.slug !== 'string' || channel.slug.toLowerCase() !== name) throw new KickError(503);
        return { id: String(channel.broadcaster_user_id), login: name, display_name: channel.slug };
      } catch (error) {
        if (!(error instanceof KickError) || error.status !== 401) throw error;
        if (token === used) token = undefined;
        if (attempt) throw new KickError(503);
      }
    }
  };
}
