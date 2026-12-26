import type { Pool } from 'pg';
import { pool } from './db.ts'; // .ts, so scripts/sync-prices.ts can import this file with node
import type { Usage } from './types.ts';

// Prices are USD per million tokens, as in https://neon.com/models.json.
export interface Tier {
  min_prompt_tokens: number; // the tier applies when the whole prompt is at least this long
  input: number;
  output?: number;
  cache_read?: number;
  cache_write?: number;
}

export interface Price {
  model: string;
  input: number;
  output: number;
  cacheRead: number | null;
  cacheWrite: number | null;
  imageOutput: number | null;
  tiers: Tier[];
  maxOutputTokens: number | null;
  contextWindow: number | null;
}

// Lookups are cached in the isolate for 60 seconds, including models with no row.
const CACHE_MS = 60_000;
const cache = new Map<string, { price: Price | null; until: number }>();

/** The price row for a catalog model ID, or null for a model with no row. */
export async function getPrice(model: string): Promise<Price | null> {
  const id = model.replace(/^databricks-/, '');
  const hit = cache.get(id);
  if (hit && hit.until > Date.now()) return hit.price;
  const { rows } = await pool.query(
    `SELECT model, input_per_m::float8 AS input, output_per_m::float8 AS output,
            cache_read_per_m::float8 AS "cacheRead", cache_write_per_m::float8 AS "cacheWrite",
            image_output_per_m::float8 AS "imageOutput", tiers,
            max_output_tokens AS "maxOutputTokens", context_window AS "contextWindow"
       FROM model_prices WHERE model = $1`,
    [id]
  );
  const price: Price | null = rows[0] ?? null;
  cache.set(id, { price, until: Date.now() + CACHE_MS });
  return price;
}

/** The rates that apply to a request with this many prompt tokens (input plus cache reads and writes). */
export function ratesFor(price: Price, promptTokens: number) {
  const tier = price.tiers
    .filter((t) => promptTokens >= t.min_prompt_tokens)
    .sort((a, b) => b.min_prompt_tokens - a.min_prompt_tokens)[0];
  const input = tier?.input ?? price.input;
  const output = tier?.output ?? price.output;
  return {
    input,
    output,
    // A model without a cache price bills cached tokens at its input rate.
    cacheRead: tier?.cache_read ?? price.cacheRead ?? input,
    cacheWrite: tier?.cache_write ?? price.cacheWrite ?? input,
    imageOutput: price.imageOutput ?? output,
  };
}

/** Cost in USD. outputTokens already includes reasoning tokens, which bill at the output rate. */
export function costUsd(usage: Usage, price: Price): number {
  const r = ratesFor(price, usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens);
  const textOutput = usage.outputTokens - usage.imageOutputTokens;
  return (
    (usage.inputTokens * r.input +
      usage.cacheReadTokens * r.cacheRead +
      usage.cacheWriteTokens * r.cacheWrite +
      textOutput * r.output +
      usage.imageOutputTokens * r.imageOutput) /
    1e6
  );
}

type CatalogRates = { input: number; output?: number; cache_read?: number; cache_write?: number };
type CatalogModel = {
  cost?: CatalogRates & {
    output_image?: number;
    tiers?: (CatalogRates & { tier?: { type: string; size: number } })[];
  };
  limit?: { context?: number; output?: number };
};

/** Upserts every priced model from models.json. Rows with source = 'custom' keep your prices. */
export async function syncPrices(db: Pool = pool): Promise<number> {
  const res = await fetch('https://neon.com/models.json');
  if (!res.ok) throw new Error(`models.json returned ${res.status}`);
  const catalog = (await res.json()) as { neon: { models: Record<string, CatalogModel> } };
  let synced = 0;
  for (const [model, { cost, limit }] of Object.entries(catalog.neon.models)) {
    if (typeof cost?.input !== 'number') continue;
    const tiers: Tier[] = (cost.tiers ?? [])
      .filter((t) => t.tier?.type === 'context')
      .map((t) => ({
        min_prompt_tokens: t.tier!.size,
        input: t.input,
        output: t.output,
        cache_read: t.cache_read,
        cache_write: t.cache_write,
      }));
    const { rowCount } = await db.query(
      `INSERT INTO model_prices (model, input_per_m, output_per_m, cache_read_per_m, cache_write_per_m,
         image_output_per_m, tiers, max_output_tokens, context_window, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now())
       ON CONFLICT (model) DO UPDATE SET
         input_per_m = EXCLUDED.input_per_m, output_per_m = EXCLUDED.output_per_m,
         cache_read_per_m = EXCLUDED.cache_read_per_m, cache_write_per_m = EXCLUDED.cache_write_per_m,
         image_output_per_m = EXCLUDED.image_output_per_m, tiers = EXCLUDED.tiers,
         max_output_tokens = EXCLUDED.max_output_tokens, context_window = EXCLUDED.context_window,
         updated_at = now()
       WHERE model_prices.source = 'catalog'`,
      [
        model,
        cost.input,
        cost.output ?? 0, // embeddings have no output price
        cost.cache_read ?? null,
        cost.cache_write ?? null,
        cost.output_image ?? null,
        JSON.stringify(tiers),
        limit?.output ?? null,
        limit?.context ?? null,
      ]
    );
    synced += rowCount ?? 0;
  }
  return synced;
}
