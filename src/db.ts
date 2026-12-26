import { attachDatabasePool } from '@neon/functions';
import { Pool } from 'pg';

// One pool per isolate, shared by the key lookup and every policy.
export const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 5 });
attachDatabasePool(pool);
