// Copies model prices from https://neon.com/models.json into model_prices:
//   node --env-file=.env.local scripts/sync-prices.ts
import pg from 'pg';
import { syncPrices } from '../src/prices.ts';

// verify-full is what pg uses for sslmode=require, and naming it skips pg's warning.
const url = new URL(process.env.DATABASE_URL!);
url.searchParams.set('sslmode', 'verify-full');
const db = new pg.Pool({ connectionString: url.toString(), max: 1 });
console.log(`synced ${await syncPrices(db)} model prices`);
await db.end();
