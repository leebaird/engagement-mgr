import 'dotenv/config';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { Client } from 'pg';
import contractJson from '../src/prisma/contract.json' with { type: 'json' };
import {
  AdoptionRefusedError,
  adoptPrisma7Database,
  contractEnums,
  readLegacyMigrations,
} from '../src/lib/prisma7-adoption';

/** Runs before `prisma db migrate`: upgrades a database Prisma 7 managed, once; does nothing otherwise. */
async function main(): Promise<void> {
  const connectionString = process.env.DATABASE_URL?.trim();
  if (!connectionString) {
    throw new Error('DATABASE_URL must be set in .env or the environment.');
  }

  const client = new Client({ connectionString });
  await client.connect();
  let state;
  try {
    state = await adoptPrisma7Database(client, {
      legacyMigrations: await readLegacyMigrations(resolve('prisma/prisma7-migrations')),
      enums: contractEnums(contractJson),
      log: (message) => process.stdout.write(`${message}\n`),
    });
  } finally {
    await client.end();
  }
  if (state !== 'prisma7') return;

  process.stdout.write('Signing the database for Prisma 8...\n');
  const sign = spawnSync('npx', ['--no-install', 'prisma', 'db', 'sign', '--no-advance-ref'], {
    stdio: 'inherit',
    env: process.env,
  });
  if (sign.status !== 0) {
    throw new Error('prisma db sign failed; the database was not signed. Fix the reported problem and run npm run db:migrate again.');
  }
  process.stdout.write('The database was upgraded from Prisma 7.\n');
}

main().catch((error) => {
  console.error(error instanceof AdoptionRefusedError ? `Cannot upgrade the database: ${error.message}` : error);
  process.exitCode = 1;
});
