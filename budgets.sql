CREATE TABLE IF NOT EXISTS budgets (
  id BIGSERIAL PRIMARY KEY,
  scope TEXT NOT NULL CHECK (scope IN ('key', 'user', 'team', 'deployment')),
  subject TEXT NOT NULL DEFAULT '*',
  period TEXT NOT NULL CHECK (period IN ('day', 'week', 'month', 'lifetime')),
  limit_usd NUMERIC(12, 6) NOT NULL CHECK (limit_usd >= 0),
  mode TEXT NOT NULL DEFAULT 'hard' CHECK (mode IN ('hard', 'soft')),
  thresholds INT[] NOT NULL DEFAULT '{50,80,100}',
  webhook_url TEXT,
  reset_at TIMESTAMPTZ NOT NULL DEFAULT '-infinity',
  note TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (scope, subject, period),
  CHECK (scope <> 'deployment' OR subject = '*')
);

CREATE TABLE IF NOT EXISTS spend_ledger (
  request_id TEXT PRIMARY KEY,
  key_id TEXT NOT NULL,
  user_id TEXT,
  team TEXT,
  model TEXT NOT NULL,
  dialect TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('reserved', 'settled', 'blocked')),
  hold_usd NUMERIC(16, 10) NOT NULL DEFAULT 0,
  cost_usd NUMERIC(16, 10) NOT NULL DEFAULT 0,
  input_tokens INT,
  output_tokens INT,
  cache_read_tokens INT,
  cache_write_tokens INT,
  image_output_tokens INT,
  http_status INT,
  blocked_by BIGINT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  settled_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS spend_ledger_key_idx ON spend_ledger (key_id, created_at);
CREATE INDEX IF NOT EXISTS spend_ledger_user_idx ON spend_ledger (user_id, created_at);
CREATE INDEX IF NOT EXISTS spend_ledger_team_idx ON spend_ledger (team, created_at);
CREATE INDEX IF NOT EXISTS spend_ledger_created_idx ON spend_ledger (created_at);

CREATE TABLE IF NOT EXISTS budget_alerts (
  id BIGSERIAL PRIMARY KEY,
  budget_id BIGINT NOT NULL REFERENCES budgets (id) ON DELETE CASCADE,
  subject TEXT NOT NULL,
  window_start TIMESTAMPTZ NOT NULL,
  threshold INT NOT NULL,
  spent_usd NUMERIC(16, 10) NOT NULL,
  limit_usd NUMERIC(12, 6) NOT NULL,
  request_id TEXT,
  webhook_status TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (budget_id, subject, window_start, threshold)
);

-- Start of the current window: UTC calendar day, ISO week (Monday), or month,
-- or the last reset for a lifetime budget.
CREATE OR REPLACE FUNCTION budget_window(p_period TEXT, p_reset_at TIMESTAMPTZ)
RETURNS TABLE (window_start TIMESTAMPTZ, resets_at TIMESTAMPTZ)
LANGUAGE sql STABLE AS $$
  SELECT GREATEST(p_reset_at, s), CASE WHEN p_period = 'lifetime' THEN NULL ELSE s + ('1 ' || p_period)::interval END
  FROM (SELECT CASE p_period
    WHEN 'lifetime' THEN '-infinity'::timestamptz
    ELSE date_trunc(p_period, now(), 'UTC') END AS s) w
$$;

-- Budgets that apply to a caller, with spend and holds in each budget's window.
-- A subject of '*' is the default for every key, user, or team without its own row.
CREATE OR REPLACE FUNCTION caller_budgets(p_key TEXT, p_user TEXT, p_team TEXT)
RETURNS TABLE (
  budget_id BIGINT, scope TEXT, subject TEXT, period TEXT, limit_usd NUMERIC, mode TEXT,
  thresholds INT[], webhook_url TEXT, window_start TIMESTAMPTZ, resets_at TIMESTAMPTZ,
  spent_usd NUMERIC, held_usd NUMERIC
)
LANGUAGE sql STABLE AS $$
  WITH picked AS (
    SELECT DISTINCT ON (b.scope, b.period) b.*,
      CASE b.scope WHEN 'key' THEN p_key WHEN 'user' THEN p_user WHEN 'team' THEN p_team ELSE '*' END AS who
    FROM budgets b
    WHERE (b.scope = 'key' AND b.subject IN (p_key, '*'))
       OR (b.scope = 'user' AND p_user IS NOT NULL AND b.subject IN (p_user, '*'))
       OR (b.scope = 'team' AND p_team IS NOT NULL AND b.subject IN (p_team, '*'))
       OR b.scope = 'deployment'
    ORDER BY b.scope, b.period, b.subject = '*'
  )
  SELECT p.id, p.scope, p.who, p.period, p.limit_usd, p.mode, p.thresholds, p.webhook_url,
    w.window_start, w.resets_at, s.spent, s.held
  FROM picked p
  CROSS JOIN LATERAL budget_window(p.period, p.reset_at) w
  -- One branch runs for each budget, so each scope reads its own index.
  CROSS JOIN LATERAL (
    SELECT COALESCE(SUM(l.cost_usd) FILTER (WHERE l.status = 'settled'), 0) AS spent,
           COALESCE(SUM(l.hold_usd) FILTER (WHERE l.status = 'reserved'), 0) AS held
    FROM (
      SELECT status, cost_usd, hold_usd FROM spend_ledger
        WHERE p.scope = 'key' AND key_id = p.who AND created_at >= w.window_start
      UNION ALL
      SELECT status, cost_usd, hold_usd FROM spend_ledger
        WHERE p.scope = 'user' AND user_id = p.who AND created_at >= w.window_start
      UNION ALL
      SELECT status, cost_usd, hold_usd FROM spend_ledger
        WHERE p.scope = 'team' AND team = p.who AND created_at >= w.window_start
      UNION ALL
      SELECT status, cost_usd, hold_usd FROM spend_ledger
        WHERE p.scope = 'deployment' AND created_at >= w.window_start
    ) l
  ) s
$$;

-- Takes an advisory lock for each budget scope of a caller, in the same order in
-- every transaction: key, user, team, deployment.
CREATE OR REPLACE FUNCTION lock_budgets(p_key TEXT, p_user TEXT, p_team TEXT)
RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('budget:key:' || p_key, 0));
  IF p_user IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('budget:user:' || p_user, 0));
  END IF;
  IF p_team IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('budget:team:' || p_team, 0));
  END IF;
  IF EXISTS (SELECT 1 FROM budgets WHERE budgets.scope = 'deployment') THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('budget:deployment', 0));
  END IF;
END;
$$;

-- Locks the caller's budgets, then records a hold for the request if every hard
-- budget has room for it, or a blocked row if one doesn't.
CREATE OR REPLACE FUNCTION reserve_spend(
  p_request_id TEXT, p_key TEXT, p_user TEXT, p_team TEXT,
  p_model TEXT, p_dialect TEXT, p_hold NUMERIC
)
RETURNS TABLE (
  budget_id BIGINT, scope TEXT, subject TEXT, period TEXT, limit_usd NUMERIC, mode TEXT,
  resets_at TIMESTAMPTZ, committed_usd NUMERIC, blocked BOOLEAN
)
LANGUAGE plpgsql AS $$
#variable_conflict use_column
BEGIN
  PERFORM lock_budgets(p_key, p_user, p_team);

  RETURN QUERY
  WITH b AS (
    SELECT * FROM caller_budgets(p_key, p_user, p_team)
  ), blocker AS (
    SELECT b.budget_id FROM b
    WHERE b.mode = 'hard' AND b.spent_usd + b.held_usd + p_hold > b.limit_usd
    ORDER BY b.limit_usd - b.spent_usd - b.held_usd
    LIMIT 1
  ), ins AS (
    INSERT INTO spend_ledger (request_id, key_id, user_id, team, model, dialect, status, hold_usd, blocked_by)
    SELECT p_request_id, p_key, p_user, p_team, p_model, p_dialect,
      CASE WHEN x.budget_id IS NULL THEN 'reserved' ELSE 'blocked' END,
      CASE WHEN x.budget_id IS NULL THEN p_hold ELSE 0 END, x.budget_id
    FROM (SELECT (SELECT budget_id FROM blocker) AS budget_id) x
  )
  SELECT b.budget_id, b.scope, b.subject, b.period, b.limit_usd, b.mode, b.resets_at,
    b.spent_usd + b.held_usd, b.budget_id IS NOT DISTINCT FROM (SELECT budget_id FROM blocker)
  FROM b;
END;
$$;

-- Locks the caller's budgets, replaces the hold with the measured cost, then
-- records each threshold the caller's budgets crossed in this window, once per window.
CREATE OR REPLACE FUNCTION settle_spend(
  p_request_id TEXT, p_cost NUMERIC, p_http_status INT,
  p_input INT, p_output INT, p_cache_read INT, p_cache_write INT, p_image_output INT
)
RETURNS TABLE (
  alert_id BIGINT, budget_id BIGINT, scope TEXT, subject TEXT, period TEXT, mode TEXT,
  threshold INT, spent_usd NUMERIC, limit_usd NUMERIC, window_start TIMESTAMPTZ, webhook_url TEXT
)
LANGUAGE plpgsql AS $$
#variable_conflict use_column
DECLARE
  r spend_ledger;
BEGIN
  -- With the same locks as reserve_spend(), the threshold check below counts the
  -- spend of requests that settle at the same time.
  PERFORM lock_budgets(l.key_id, l.user_id, l.team)
  FROM spend_ledger l WHERE l.request_id = p_request_id AND l.status = 'reserved';

  UPDATE spend_ledger l
  SET status = 'settled', cost_usd = p_cost, http_status = p_http_status,
      input_tokens = p_input, output_tokens = p_output, cache_read_tokens = p_cache_read,
      cache_write_tokens = p_cache_write, image_output_tokens = p_image_output, settled_at = now()
  WHERE l.request_id = p_request_id AND l.status = 'reserved'
  RETURNING * INTO r;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  RETURN QUERY
  WITH crossed AS (
    SELECT b.*, t AS threshold
    FROM caller_budgets(r.key_id, r.user_id, r.team) b
    CROSS JOIN LATERAL unnest(b.thresholds) t
    WHERE b.limit_usd > 0 AND b.spent_usd * 100 >= b.limit_usd * t
  ), ins AS (
    INSERT INTO budget_alerts (budget_id, subject, window_start, threshold, spent_usd, limit_usd, request_id)
    SELECT c.budget_id, c.subject, c.window_start, c.threshold, c.spent_usd, c.limit_usd, p_request_id
    FROM crossed c
    ON CONFLICT (budget_id, subject, window_start, threshold) DO NOTHING
    RETURNING budget_alerts.id, budget_alerts.budget_id, budget_alerts.subject, budget_alerts.threshold
  )
  SELECT i.id, i.budget_id, c.scope, i.subject, c.period, c.mode, i.threshold, c.spent_usd,
    c.limit_usd, c.window_start, c.webhook_url
  FROM ins i JOIN crossed c ON c.budget_id = i.budget_id AND c.threshold = i.threshold;
END;
$$;
