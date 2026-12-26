import { createHash } from 'node:crypto';
import { pool } from './db';
import type { Caller, Resolver } from './types';

const KEY_FORMAT = /^npk_[0-9a-f]{8}_[A-Za-z0-9_-]{32}$/;

// Lookups are cached in the isolate for this long, so a revoked key
// keeps working on an isolate that cached it for up to 30 seconds.
const CACHE_TTL_MS = 30_000;
const hits = new Map<string, { caller: Caller; until: number }>();
const misses = new Map<string, number>();

// Map keeps insertion order, so the first key is the oldest entry.
function remember<V>(map: Map<string, V>, key: string, value: V, limit: number) {
  map.delete(key);
  map.set(key, value);
  if (map.size > limit) map.delete(map.keys().next().value!);
}

export function hashKey(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}

export const proxyKeys: Resolver = {
  name: 'proxy-keys',
  async resolve(token) {
    if (!KEY_FORMAT.test(token)) return null;
    const hash = hashKey(token);
    const now = Date.now();
    const hit = hits.get(hash);
    // A copy, so a policy that changes it doesn't change it for other requests.
    if (hit && hit.until > now) return structuredClone(hit.caller);
    if ((misses.get(hash) ?? 0) > now) return null;

    const { rows } = await pool.query(
      `SELECT id, name, user_id, team, meta, expires_at
         FROM proxy_keys
        WHERE key_hash = $1 AND revoked_at IS NULL
          AND (expires_at IS NULL OR expires_at > now())`,
      [hash]
    );
    const row = rows[0];
    if (!row) {
      remember(misses, hash, now + CACHE_TTL_MS, 1_000);
      return null;
    }
    const caller: Caller = {
      keyId: row.id,
      name: row.name,
      userId: row.user_id ?? undefined,
      team: row.team ?? undefined,
      source: 'key',
      meta: row.meta ?? {},
    };
    // Never cache a key past its expiry.
    const expires = row.expires_at ? new Date(row.expires_at).getTime() : Infinity;
    remember(hits, hash, { caller, until: Math.min(now + CACHE_TTL_MS, expires) }, 10_000);
    return structuredClone(caller);
  },
};
