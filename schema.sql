BEGIN;

CREATE TABLE IF NOT EXISTS channels (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  twitch_id varchar(50) NOT NULL CONSTRAINT idx_twitch_id UNIQUE,
  name varchar(255) NOT NULL CONSTRAINT idx_name UNIQUE CHECK (name = lower(name)),
  display_name varchar(255),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz
);

CREATE TABLE IF NOT EXISTS kick_channels (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kick_id varchar(50) NOT NULL UNIQUE,
  name varchar(255) NOT NULL UNIQUE CHECK (name = lower(name)),
  display_name varchar(255),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz
);

CREATE TABLE IF NOT EXISTS rate_limits (
  key text PRIMARY KEY,
  hits integer NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rate_limits_expiry ON rate_limits (expires_at);

COMMIT;
