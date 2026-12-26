// Manage proxy keys:
//   node --env-file=.env.local scripts/keys.ts create --name <name> [--user <id>] [--team <team>] [--days <n>] [--meta <json>]
//   node --env-file=.env.local scripts/keys.ts list
//   node --env-file=.env.local scripts/keys.ts revoke <key-id>
import { createHash, randomBytes } from 'node:crypto';
import { parseArgs } from 'node:util';
import pg from 'pg';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    name: { type: 'string' },
    user: { type: 'string' },
    team: { type: 'string' },
    days: { type: 'string' },
    meta: { type: 'string' },
  },
});
const [command, keyId] = positionals;
// verify-full is what pg uses for sslmode=require, and naming it skips pg's warning.
const url = new URL(process.env.DATABASE_URL!);
url.searchParams.set('sslmode', 'verify-full');
const client = new pg.Client({ connectionString: url.toString() });
await client.connect();

try {
  if (command === 'create') {
    if (!values.name) throw new Error('create needs --name');
    const id = randomBytes(4).toString('hex');
    const key = `npk_${id}_${randomBytes(24).toString('base64url')}`;
    const hash = createHash('sha256').update(key).digest('hex');
    await client.query(
      `INSERT INTO proxy_keys (id, key_hash, name, user_id, team, meta, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, now() + make_interval(days => $7::int))`,
      [
        id,
        hash,
        values.name,
        values.user ?? null,
        values.team ?? null,
        values.meta ?? '{}',
        values.days ?? null,
      ]
    );
    // The key is printed once. Only its hash is stored.
    console.log(`id:  ${id}\nkey: ${key}`);
  } else if (command === 'list') {
    const { rows } = await client.query(
      `SELECT id, name, user_id, team, to_char(created_at, 'YYYY-MM-DD') AS created,
              to_char(expires_at, 'YYYY-MM-DD') AS expires,
              CASE WHEN revoked_at IS NOT NULL THEN 'revoked'
                   WHEN expires_at <= now() THEN 'expired' ELSE 'active' END AS status
         FROM proxy_keys ORDER BY created_at`
    );
    console.table(rows);
  } else if (command === 'revoke') {
    if (!keyId) throw new Error('revoke needs a key ID');
    const { rowCount } = await client.query(
      'UPDATE proxy_keys SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL',
      [keyId]
    );
    console.log(rowCount ? `revoked ${keyId}` : `no active key ${keyId}`);
  } else {
    throw new Error('usage: keys.ts create | list | revoke <key-id>');
  }
} finally {
  await client.end();
}
