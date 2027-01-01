import { Pool } from 'pg';
import postgres from '@prisma/orm-postgres/runtime';
import { contractFromJson } from '@prisma/orm-postgres/static';
import type { Contract } from '@/prisma/contract';
import contractJson from '@/prisma/contract.json' with { type: 'json' };

const connectionString = process.env.DATABASE_URL;

export const contract = contractFromJson<Contract>(contractJson);

function createDatabase(pgPool: Pool) {
  return postgres({ contract, pg: pgPool });
}

export type Database = ReturnType<typeof createDatabase>;
export type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];
/** The query members shared by the client and a transaction. */
export type Queryable = Database | Transaction;

const globalForDatabase = global as unknown as {
  pool?: Pool;
  db?: Database;
};

const pool = globalForDatabase.pool ?? new Pool({ connectionString });
const db = globalForDatabase.db ?? createDatabase(pool);

if (process.env.NODE_ENV !== 'production') {
  globalForDatabase.pool = pool;
  globalForDatabase.db = db;
}

export { db, pool };
