import { createHash, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ClientBase } from 'pg';

/**
 * One-time adoption of a database that Prisma 7 managed, so Prisma 8 can take it over.
 *
 * Prisma 7 recorded its migrations in `public._prisma_migrations`; Prisma 8 records a contract
 * signature in `prisma.signatures`. A database with the first and not the second is adopted by:
 * 1. applying any Prisma 7 migration it has not applied yet, recorded as `prisma migrate deploy` did;
 * 2. rebuilding each enum whose values differ from the contract only in order (Prisma 7's
 *    migrations left some in another order, which Prisma 8 verifies);
 * 3. signing it with `prisma db sign` (done by the caller, after this module commits).
 * Anything else is refused with an explanation, so no data is changed that cannot be converted exactly.
 */

/** Prisma 8 supports PostgreSQL 15 and newer; `server_version_num` of 15.0. */
export const MIN_SERVER_VERSION_NUM = 150000;

/** Prisma 7's own advisory lock key for `migrate deploy`, so a Prisma 7 deploy and this adoption never overlap. */
const PRISMA7_MIGRATE_LOCK_ID = 72707369;

export class AdoptionRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AdoptionRefusedError';
  }
}

export type DatabaseState = 'prisma8' | 'empty' | 'prisma7' | 'unknown';

export type LegacyMigration = { name: string; sql: string; checksum: string };

export type EnumDefinition = { typeName: string; members: readonly string[] };

export type EnumRepair = {
  typeName: string;
  current: readonly string[];
  expected: readonly string[];
  /** Labels the database has and the contract does not. */
  extra: readonly string[];
  /** Labels the contract has and the database does not. */
  missing: readonly string[];
};

export async function readLegacyMigrations(directory: string): Promise<LegacyMigration[]> {
  const names = (await readdir(directory, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  return Promise.all(
    names.map(async (name) => {
      const sql = await readFile(join(directory, name, 'migration.sql'), 'utf8');
      return { name, sql, checksum: createHash('sha256').update(sql).digest('hex') };
    })
  );
}

/** The contract's native enums, from the emitted contract.json. */
export function contractEnums(contractJson: unknown): EnumDefinition[] {
  const enums = (contractJson as {
    storage?: { namespaces?: { public?: { entries?: { native_enum?: Record<string, EnumDefinition> } } } };
  }).storage?.namespaces?.public?.entries?.native_enum;
  if (!enums) throw new Error('The emitted contract lists no enums. Run npx prisma contract emit.');
  return Object.values(enums).map(({ typeName, members }) => ({ typeName, members }));
}

/** Compares the database's enums with the contract's; returns the ones that need work. */
export function planEnumRepairs(
  expected: readonly EnumDefinition[],
  actual: ReadonlyMap<string, readonly string[]>
): EnumRepair[] {
  const repairs: EnumRepair[] = [];
  for (const { typeName, members } of expected) {
    const current = actual.get(typeName);
    if (!current) {
      throw new AdoptionRefusedError(`The database has no enum type "${typeName}".`);
    }
    if (current.length === members.length && current.every((label, index) => label === members[index])) {
      continue;
    }
    repairs.push({
      typeName,
      current,
      expected: members,
      extra: current.filter((label) => !members.includes(label)),
      missing: members.filter((label) => !current.includes(label)),
    });
  }
  return repairs;
}

export async function databaseState(client: ClientBase): Promise<DatabaseState> {
  const { rows } = await client.query<{ signatures: string | null; migrations: string | null; tables: string }>(`
    SELECT
      to_regclass('prisma.signatures')::text AS signatures,
      to_regclass('public._prisma_migrations')::text AS migrations,
      (SELECT count(*) FROM pg_tables WHERE schemaname = 'public')::text AS tables
  `);
  const row = rows[0];
  if (row.signatures) return 'prisma8';
  if (row.migrations) return 'prisma7';
  return Number(row.tables) === 0 ? 'empty' : 'unknown';
}

async function applyMissingLegacyMigrations(
  client: ClientBase,
  migrations: readonly LegacyMigration[],
  log: (message: string) => void
): Promise<void> {
  const { rows } = await client.query<{
    migration_name: string;
    checksum: string;
    finished_at: Date | null;
    rolled_back_at: Date | null;
  }>('SELECT migration_name, checksum, finished_at, rolled_back_at FROM "_prisma_migrations"');
  const known = new Set(migrations.map((migration) => migration.name));

  const failed = rows.filter((row) => row.finished_at === null && row.rolled_back_at === null);
  if (failed.length) {
    throw new AdoptionRefusedError(
      `Prisma 7 recorded a failed migration (${failed.map((row) => row.migration_name).join(', ')}). ` +
        'Resolve it before upgrading: see https://pris.ly/d/migrate-resolve'
    );
  }
  const unknown = rows.filter((row) => row.rolled_back_at === null && !known.has(row.migration_name));
  if (unknown.length) {
    throw new AdoptionRefusedError(
      `The database has Prisma 7 migrations this version does not know (${unknown
        .map((row) => row.migration_name)
        .join(', ')}). It may belong to a newer or modified copy of the application.`
    );
  }
  const applied = new Map(
    rows.filter((row) => row.finished_at !== null && row.rolled_back_at === null).map((row) => [row.migration_name, row])
  );
  for (const migration of migrations) {
    const record = applied.get(migration.name);
    if (record && record.checksum !== migration.checksum) {
      throw new AdoptionRefusedError(
        `Prisma 7 migration ${migration.name} was changed after it was applied (checksum mismatch).`
      );
    }
  }

  for (const migration of migrations) {
    if (applied.has(migration.name)) continue;
    log(`Applying Prisma 7 migration ${migration.name}...`);
    // Recorded exactly as `prisma migrate deploy` records a migration, and sent the way it sends one:
    // the whole script as one simple-protocol query.
    const id = randomUUID();
    await client.query(
      `INSERT INTO "_prisma_migrations" (id, checksum, migration_name, started_at, applied_steps_count)
       VALUES ($1, $2, $3, now(), 0)`,
      [id, migration.checksum, migration.name]
    );
    try {
      await client.query(migration.sql);
    } catch (error) {
      await client.query('UPDATE "_prisma_migrations" SET logs = $2 WHERE id = $1', [id, String(error)]);
      throw error;
    }
    await client.query(
      'UPDATE "_prisma_migrations" SET finished_at = now(), applied_steps_count = 1 WHERE id = $1',
      [id]
    );
  }
}

async function readEnums(client: ClientBase): Promise<Map<string, string[]>> {
  const { rows } = await client.query<{ type_name: string; labels: string[] }>(`
    SELECT t.typname AS type_name, array_agg(e.enumlabel::text ORDER BY e.enumsortorder) AS labels
    FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    JOIN pg_enum e ON e.enumtypid = t.oid
    WHERE n.nspname = 'public'
    GROUP BY t.typname
  `);
  return new Map(rows.map((row) => [row.type_name, row.labels]));
}

function quoteIdentifier(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function quoteLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

async function rebuildEnum(client: ClientBase, repair: EnumRepair): Promise<void> {
  const type = quoteIdentifier(repair.typeName);
  const { rows: columns } = await client.query<{ table_name: string; column_name: string; column_default: string | null }>(
    `
      SELECT c.relname AS table_name, a.attname AS column_name, pg_get_expr(d.adbin, d.adrelid) AS column_default
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_type t ON t.oid = a.atttypid
      LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      WHERE t.typname = $1 AND n.nspname = 'public' AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped
    `,
    [repair.typeName]
  );
  for (const label of repair.extra) {
    for (const column of columns) {
      const { rows } = await client.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM public.${quoteIdentifier(column.table_name)}
         WHERE ${quoteIdentifier(column.column_name)}::text = $1`,
        [label]
      );
      if (Number(rows[0].count) > 0) {
        throw new AdoptionRefusedError(
          `${rows[0].count} row(s) of "${column.table_name}" have the ${repair.typeName} value "${label}", ` +
            'which this version no longer supports. Change them to a supported value, then run npm run db:migrate again.'
        );
      }
    }
  }

  const previous = quoteIdentifier(`${repair.typeName}_prisma7`);
  await client.query(`ALTER TYPE public.${type} RENAME TO ${previous}`);
  await client.query(`CREATE TYPE public.${type} AS ENUM (${repair.expected.map(quoteLiteral).join(', ')})`);
  for (const column of columns) {
    const table = `public.${quoteIdentifier(column.table_name)}`;
    const name = quoteIdentifier(column.column_name);
    if (column.column_default !== null) {
      await client.query(`ALTER TABLE ${table} ALTER COLUMN ${name} DROP DEFAULT`);
    }
    await client.query(`ALTER TABLE ${table} ALTER COLUMN ${name} TYPE public.${type} USING ${name}::text::public.${type}`);
    if (column.column_default !== null) {
      // The default was read before the rename, so it names the type by its original name.
      await client.query(`ALTER TABLE ${table} ALTER COLUMN ${name} SET DEFAULT ${column.column_default}`);
    }
  }
  await client.query(`DROP TYPE public.${previous}`);
}

/**
 * Brings a Prisma 7 database to the shape the contract describes. Returns what it found;
 * the caller signs the database when the result is 'prisma7'.
 */
export async function adoptPrisma7Database(
  client: ClientBase,
  options: {
    legacyMigrations: readonly LegacyMigration[];
    enums: readonly EnumDefinition[];
    log?: (message: string) => void;
  }
): Promise<DatabaseState> {
  const log = options.log ?? (() => {});
  const { rows: versionRows } = await client.query<{ version: string; versionNum: string }>(
    "SELECT current_setting('server_version') AS version, current_setting('server_version_num') AS \"versionNum\""
  );
  if (Number(versionRows[0].versionNum) < MIN_SERVER_VERSION_NUM) {
    throw new AdoptionRefusedError(
      `PostgreSQL ${versionRows[0].version} is too old: Prisma 8 needs PostgreSQL 15 or newer. ` +
        'Upgrade the PostgreSQL server (for example with pg_upgradecluster), then run npm run db:migrate again.'
    );
  }
  await client.query('SELECT pg_advisory_lock($1)', [PRISMA7_MIGRATE_LOCK_ID]);
  try {
    const state = await databaseState(client);
    if (state === 'unknown') {
      throw new AdoptionRefusedError(
        'The database has tables but no migration history from Prisma 7 or Prisma 8, so it cannot be upgraded automatically.'
      );
    }
    if (state !== 'prisma7') return state;

    log('Upgrading a Prisma 7 database to Prisma 8...');
    await applyMissingLegacyMigrations(client, options.legacyMigrations, log);

    await client.query('BEGIN');
    try {
      const repairs = planEnumRepairs(options.enums, await readEnums(client));
      for (const repair of repairs) {
        if (repair.missing.length) {
          throw new AdoptionRefusedError(
            `Enum ${repair.typeName} lacks ${repair.missing.join(', ')} after every Prisma 7 migration was applied.`
          );
        }
        log(`Reordering enum ${repair.typeName} to match the contract...`);
        await rebuildEnum(client, repair);
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
    return state;
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [PRISMA7_MIGRATE_LOCK_ID]);
  }
}
