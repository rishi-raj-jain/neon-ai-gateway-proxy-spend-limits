import { createHmac } from 'node:crypto';
import { authenticate } from '../caller';
import { pool } from '../db';
import { errorResponse } from '../errors';
import { costUsd, getPrice, ratesFor, type Price } from '../prices';
import type { Ctx, Policy, ProxyRequest } from '../types';

// Output limit the proxy sets on requests that don't send one.
const DEFAULT_MAX_TOKENS = 4096;
// Set to true to forward requests for models with no row in model_prices, at no cost.
const ALLOW_UNPRICED = false;
// Input estimate for each inline image or file in a request.
const MEDIA_TOKENS = 2000;
const PERIOD_LABEL = {
  day: 'Daily',
  week: 'Weekly',
  month: 'Monthly',
  lifetime: 'Lifetime',
};

type Budget = {
  budget_id: string;
  scope: 'key' | 'user' | 'team' | 'deployment';
  subject: string;
  period: keyof typeof PERIOD_LABEL;
  limit_usd: string;
  mode: 'hard' | 'soft';
  resets_at: Date | null;
  committed_usd: string;
  blocked: boolean;
};
type Hold = { hold: number; blocked: boolean };

// Dollars with two decimals, or three significant digits below $1.
function usd(value: number | string): string {
  const n = Number(value);
  return `$${n.toFixed(n >= 1 || n <= 0 ? 2 : 2 - Math.floor(Math.log10(n)))}`;
}

// About three characters per token, plus a flat amount for each inline image or
// file (a long base64 string), so the estimate is above the count for most text.
function estimateInputTokens(body: unknown): number {
  let media = 0;
  const text = JSON.stringify(body ?? {}, (_key, value) => {
    if (
      typeof value === 'string' &&
      value.length > 1000 &&
      /^(data:|[A-Za-z0-9+/=]+$)/.test(value.slice(0, 200))
    ) {
      media++;
      return '';
    }
    return value;
  });
  return Math.ceil(text.length / 3) + media * MEDIA_TOKENS;
}

// Reads the output limit from each API's field, and sets DEFAULT_MAX_TOKENS
// when the caller sends none, so the hold covers the most the model can write.
function outputLimit(req: ProxyRequest): number {
  const body = req.body ?? {};
  switch (req.dialect) {
    case 'chat':
      return (
        body.max_completion_tokens ??
        body.max_tokens ??
        (body.max_completion_tokens = DEFAULT_MAX_TOKENS)
      );
    case 'responses':
      return (body.max_output_tokens ??= DEFAULT_MAX_TOKENS);
    case 'anthropic':
      return (body.max_tokens ??= DEFAULT_MAX_TOKENS);
    case 'gemini':
      body.generationConfig ??= {};
      return (body.generationConfig.maxOutputTokens ??= DEFAULT_MAX_TOKENS);
    default:
      return 0;
  }
}

// Chat Completions `n` and Gemini `candidateCount` ask for several outputs, each
// up to the output limit.
function outputCount(req: ProxyRequest): number {
  const body = req.body ?? {};
  const n =
    req.dialect === 'chat'
      ? body.n
      : req.dialect === 'gemini'
        ? body.generationConfig?.candidateCount
        : 1;
  return Number.isInteger(n) && n > 1 ? n : 1;
}

// The most this request can cost: the input estimate at the input rate, plus
// the output limit (capped at the model's own limit) for each output at the
// output or image rate.
function holdFor(price: Price, req: ProxyRequest): number {
  const input = estimateInputTokens(req.body);
  const output = Math.min(outputLimit(req), price.maxOutputTokens ?? Infinity) * outputCount(req);
  const r = ratesFor(price, input);
  return (input * r.input + output * Math.max(r.output, r.imageOutput)) / 1e6;
}

function left(b: Budget, hold: number): number {
  return Number(b.limit_usd) - Number(b.committed_usd) - hold;
}

// Headers for the budget with the least left after this request's hold.
function budgetHeaders(budgets: Budget[], hold: number): Record<string, string> {
  const [b] = [...budgets].sort((x, y) => left(x, hold) - left(y, hold));
  if (!b) return {};
  return {
    'x-budget-scope': `${b.scope}:${b.period}`,
    'x-budget-limit': Number(b.limit_usd).toFixed(6),
    'x-budget-remaining': Math.max(0, left(b, hold)).toFixed(6),
    ...(b.resets_at && { 'x-budget-reset': b.resets_at.toISOString() }),
  };
}

function budgetName(b: Budget, ctx: Ctx): string {
  const who =
    b.scope === 'key'
      ? `key "${ctx.caller.name}"`
      : b.scope === 'deployment'
        ? 'this deployment'
        : `${b.scope} "${b.subject}"`;
  return `${PERIOD_LABEL[b.period]} budget for ${who}`;
}

// Signs the alert with BUDGET_WEBHOOK_SECRET and records the response status.
async function sendAlert(alert: any, requestId: string): Promise<void> {
  const body = JSON.stringify({
    type: 'budget.threshold',
    alert_id: alert.alert_id,
    budget: {
      id: alert.budget_id,
      scope: alert.scope,
      subject: alert.subject,
      period: alert.period,
      mode: alert.mode,
    },
    threshold: alert.threshold,
    spent_usd: Number(alert.spent_usd),
    limit_usd: Number(alert.limit_usd),
    window_start: alert.window_start,
    request_id: requestId,
  });
  const signature = createHmac('sha256', process.env.BUDGET_WEBHOOK_SECRET ?? '')
    .update(body)
    .digest('hex');
  let status: string;
  try {
    const res = await fetch(alert.webhook_url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-budget-signature': `sha256=${signature}`,
      },
      body,
      signal: AbortSignal.timeout(10_000),
    });
    status = String(res.status);
  } catch (err) {
    status = `error: ${(err as Error).message}`;
  }
  await pool.query('UPDATE budget_alerts SET webhook_status = $2 WHERE id = $1', [
    alert.alert_id,
    status,
  ]);
}

export const spendLimits: Policy = {
  name: 'spend-limits',

  // GET /_proxy/spend-limits returns the caller's budgets, spend, and holds.
  routes(app) {
    app.get('/_proxy/spend-limits', async (c) => {
      const caller = await authenticate(c);
      if (!caller)
        return c.json({ error: { message: 'Missing, invalid, or revoked proxy key' } }, 401);
      const { rows } = await pool.query(
        `SELECT scope, subject, period, mode, round(limit_usd, 6) AS limit_usd,
                round(spent_usd, 6) AS spent_usd, round(held_usd, 6) AS held_usd,
                round(limit_usd - spent_usd - held_usd, 6) AS remaining_usd, resets_at
         FROM caller_budgets($1, $2, $3) ORDER BY limit_usd - spent_usd - held_usd`,
        [caller.keyId, caller.userId ?? null, caller.team ?? null]
      );
      return c.json({ key: caller.name, budgets: rows });
    });
  },

  async before(ctx) {
    const { req, caller } = ctx;
    if (!req.model || req.dialect === 'models') return;

    const price = await getPrice(req.model);
    if (!price && !ALLOW_UNPRICED) {
      return errorResponse(
        ctx,
        403,
        'model_not_priced',
        `No price for model "${req.model}" in model_prices`
      );
    }
    const hold = price ? holdFor(price, req) : 0;

    // Holds the most this request can cost, or records it as blocked, in one
    // transaction under per-key, user, team, and deployment advisory locks.
    const { rows } = await pool.query<Budget>(
      'SELECT * FROM reserve_spend($1, $2, $3, $4, $5, $6, $7)',
      [
        ctx.requestId,
        caller.keyId,
        caller.userId ?? null,
        caller.team ?? null,
        req.model,
        req.dialect,
        hold,
      ]
    );
    const blocker = rows.find((b) => b.blocked);
    // A blocked request records no hold, so its headers don't subtract one.
    const headers = budgetHeaders(rows, blocker ? 0 : hold);
    ctx.state.spend = { hold, blocked: Boolean(blocker) } satisfies Hold;
    ctx.state.spendHeaders = headers;

    if (blocker) {
      const resets = blocker.resets_at ? ` It resets at ${blocker.resets_at.toISOString()}.` : '';
      const message =
        `${budgetName(blocker, ctx)} is used up: ${usd(blocker.committed_usd)} of ${usd(blocker.limit_usd)} ` +
        `is spent or held, and this request needs up to ${usd(hold)}.${resets}`;
      return errorResponse(ctx, 402, 'budget_exceeded', message, headers);
    }
  },

  async forward(ctx, next) {
    const res = await next();
    const headers = new Headers(res.headers);
    for (const [name, value] of Object.entries(
      (ctx.state.spendHeaders ?? {}) as Record<string, string>
    )) {
      headers.set(name, value);
    }
    return new Response(res.body, {
      status: res.status,
      statusText: res.statusText,
      headers,
    });
  },

  async after(ctx, res, usage) {
    const spend = ctx.state.spend as Hold | undefined;
    if (!spend || spend.blocked) return;
    // A failed request costs nothing. A response without usage, or with usage the
    // proxy estimated after the caller left, keeps its hold as the cost. Usage is
    // priced for the model that was sent, in case another policy changed it.
    let cost = 0;
    if (res.status < 400) {
      const price = usage && !usage.estimated ? await getPrice(usage.model) : null;
      cost = price && usage ? costUsd(usage, price) : spend.hold;
    }

    const { rows: alerts } = await pool.query(
      'SELECT * FROM settle_spend($1, $2, $3, $4, $5, $6, $7, $8)',
      [
        ctx.requestId,
        cost,
        res.status,
        usage?.inputTokens ?? null,
        usage?.outputTokens ?? null,
        usage?.cacheReadTokens ?? null,
        usage?.cacheWriteTokens ?? null,
        usage?.imageOutputTokens ?? null,
      ]
    );
    for (const alert of alerts) if (alert.webhook_url) await sendAlert(alert, ctx.requestId);
  },
};
