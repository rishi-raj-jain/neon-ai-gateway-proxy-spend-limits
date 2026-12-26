CREATE TABLE IF NOT EXISTS proxy_keys (
  id         text PRIMARY KEY,
  key_hash   text NOT NULL UNIQUE,
  name       text NOT NULL,
  user_id    text,
  team       text,
  meta       jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz,
  revoked_at timestamptz
);

-- Prices in USD per million tokens, synced from https://neon.com/models.json.
CREATE TABLE IF NOT EXISTS model_prices (
  model              text PRIMARY KEY,
  input_per_m        numeric(12, 6) NOT NULL,
  output_per_m       numeric(12, 6) NOT NULL DEFAULT 0,
  cache_read_per_m   numeric(12, 6),
  cache_write_per_m  numeric(12, 6),
  image_output_per_m numeric(12, 6),
  tiers              jsonb NOT NULL DEFAULT '[]',
  max_output_tokens  int,
  context_window     int,
  source             text NOT NULL DEFAULT 'catalog' CHECK (source IN ('catalog', 'custom')),
  updated_at         timestamptz NOT NULL DEFAULT now()
);
