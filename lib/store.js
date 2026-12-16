import pg from 'pg';

export function createStore(getDatabaseUrl = () => process.env.DATABASE_URL) {
  let pool;
  function query(sql, values) {
    if (!pool) {
      const connectionString = getDatabaseUrl();
      if (!connectionString) throw new Error('DATABASE_URL missing');
      pool = new pg.Pool({ connectionString, max: 2, connectionTimeoutMillis: 4000,
        idleTimeoutMillis: 10000, statement_timeout: 4000, allowExitOnIdle: true });
      pool.on('error', err => console.error('database_idle_error', err.code));
    }
    return pool.query(sql, values);
  }

  return {
    async cached(name, platform = 'twitch') {
      const table = platform === 'kick' ? 'kick_channels' : 'channels';
      const idColumn = platform === 'kick' ? 'kick_id' : 'twitch_id';
      try {
        const { rows } = await query(`UPDATE ${table} SET last_used_at = now() WHERE name = $1
          RETURNING ${idColumn} AS id, name, updated_at AS "resolvedAt"`, [name]);
        return rows[0];
      } catch (error) {
        console.error('cache_touch_failed', error.code);
        const { rows } = await query(`SELECT ${idColumn} AS id, name, updated_at AS "resolvedAt"
          FROM ${table} WHERE name = $1`, [name]);
        return rows[0];
      }
    },
    async save(user, platform = 'twitch') {
      const table = platform === 'kick' ? 'kick_channels' : 'channels';
      const idColumn = platform === 'kick' ? 'kick_id' : 'twitch_id';
      const { rows } = await query(`INSERT INTO ${table} (${idColumn}, name, display_name, last_used_at)
        VALUES ($1, $2, $3, now()) ON CONFLICT (${idColumn}) DO UPDATE SET
        name = excluded.name, display_name = excluded.display_name, updated_at = now(), last_used_at = now()
        RETURNING ${idColumn} AS id, name, updated_at AS "resolvedAt"`, [user.id, user.login, user.display_name]);
      return rows[0];
    },
    async remove(name, platform = 'twitch') {
      const table = platform === 'kick' ? 'kick_channels' : 'channels';
      const prefix = platform === 'kick' ? 'channel:kick:' : 'channel:';
      return (await query(`WITH removed AS (DELETE FROM ${table} WHERE name = $1 RETURNING name),
        cooldown AS (DELETE FROM rate_limits WHERE key IN (SELECT $2 || name FROM removed))
        SELECT name FROM removed`, [name, prefix])).rowCount > 0;
    },
    async limit(key, max) {
      // Reclaim expired keys during traffic; no scheduled Hobby job needed.
      await query(`DELETE FROM rate_limits WHERE key IN
        (SELECT key FROM rate_limits WHERE expires_at <= now() LIMIT 50 FOR UPDATE SKIP LOCKED)`);
      const { rows: [row] } = await query(`INSERT INTO rate_limits (key, hits, expires_at)
        VALUES ($1, 1, now() + interval '1 minute') ON CONFLICT (key) DO UPDATE SET
        hits = CASE WHEN rate_limits.expires_at <= now() THEN 1 ELSE least(rate_limits.hits + 1, $2 + 1) END,
        expires_at = CASE WHEN rate_limits.expires_at <= now() THEN excluded.expires_at ELSE rate_limits.expires_at END
        RETURNING hits, ceil(extract(epoch FROM expires_at - now()))::integer AS seconds`, [key, max]);
      return row.hits > max ? row.seconds : 0;
    }
  };
}
