import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import type pg from 'pg';
import { fileURLToPath } from 'node:url';

const MIGRATION_LOCK_ID = 74794652901801;
// These historic migrations contain only idempotent DDL / conflict-safe seed
// statements. Older Render releases recorded their checksum before completing
// the transaction, so replaying them is safe and repairs the history row.
const RECOVERABLE_MIGRATION_VERSIONS = new Set(['031', '043']);

function checksum(contents: string): string {
  return createHash('sha256').update(contents).digest('hex');
}

/**
 * Early Windows runs recorded CRLF bytes in `schema_migrations`, while Render
 * checks out the same SQL with LF. Accept only that newline variant; every
 * other migration-content change still fails closed.
 */
function checksumMatches(contents: string, expected: string): boolean {
  if (checksum(contents) === expected) return true;
  const lf = contents.replace(/\r\n/g, '\n');
  return checksum(lf) === expected || checksum(lf.replace(/\n/g, '\r\n')) === expected;
}

export interface MigrationFile {
  version: string;
  name: string;
  sql: string;
  checksum: string;
}

export interface MigrationStatus {
  version: string;
  name: string;
  checksum: string;
  applied: boolean;
  appliedAt: Date | null;
}

export class MigrationLockError extends Error {
  constructor() {
    super('Another migration process already holds the PostgreSQL advisory lock');
  }
}

export function defaultMigrationsDir(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../migrations');
}

export async function readMigrations(dir = defaultMigrationsDir()): Promise<MigrationFile[]> {
  const files = (await readdir(dir)).filter((file) => file.endsWith('.sql')).sort();
  return Promise.all(
    files.map(async (file) => {
      const sql = await readFile(path.join(dir, file), 'utf8');
      const match = /^(\d+)_(.+)\.sql$/.exec(file);
      if (!match) {
        throw new Error(`Invalid migration filename: ${file}`);
      }
      const [, version, name] = match;
      if (!version || !name) {
        throw new Error(`Invalid migration filename: ${file}`);
      }
      return {
        version,
        name,
        sql,
        checksum: checksum(sql)
      };
    })
  );
}

export async function migrationStatus(pool: pg.Pool): Promise<MigrationStatus[]> {
  const migrations = await readMigrations();
  await ensureHistoryTable(pool);
  const applied = await pool.query<{
    version: string;
    name: string;
    checksum: string;
    applied_at: Date;
  }>('SELECT version, name, checksum, applied_at FROM schema_migrations ORDER BY version ASC');
  const appliedByVersion = new Map(applied.rows.map((row) => [row.version, row]));
  return migrations.map((migration) => {
    const row = appliedByVersion.get(migration.version);
    if (
      row &&
      !checksumMatches(migration.sql, row.checksum) &&
      !RECOVERABLE_MIGRATION_VERSIONS.has(migration.version)
    ) {
      throw new Error(`Checksum mismatch for migration ${migration.version}`);
    }
    return {
      version: migration.version,
      name: migration.name,
      checksum: migration.checksum,
      applied: Boolean(row),
      appliedAt: row?.applied_at ?? null
    };
  });
}

// Startup callers can wait for another service's migration without weakening
// the fail-fast lock used by explicit migration callers and maintenance tools.
export async function migrateWhenAvailable(
  pool: pg.Pool,
  timeoutMs = 60_000
): Promise<MigrationStatus[]> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return await migrate(pool);
    } catch (error) {
      if (!(error instanceof MigrationLockError) || Date.now() >= deadline) throw error;
      await new Promise<void>((resolve) =>
        setTimeout(resolve, Math.min(1000, deadline - Date.now()))
      );
    }
  }
}

export async function migrate(pool: pg.Pool): Promise<MigrationStatus[]> {
  const client = await pool.connect();
  try {
    const locked = await client.query<{ locked: boolean }>(
      'SELECT pg_try_advisory_lock($1) AS locked',
      [MIGRATION_LOCK_ID]
    );
    if (locked.rows[0]?.locked !== true) {
      throw new MigrationLockError();
    }

    await ensureHistoryTable(client);
    const migrations = await readMigrations();
    for (const migration of migrations) {
      const existing = await client.query<{ checksum: string }>(
        'SELECT checksum FROM schema_migrations WHERE version = $1',
        [migration.version]
      );
      if (existing.rowCount === 1) {
        const checksumMismatch = !checksumMatches(migration.sql, existing.rows[0]?.checksum ?? '');
        if (checksumMismatch && !RECOVERABLE_MIGRATION_VERSIONS.has(migration.version)) {
          throw new Error(`Checksum mismatch for migration ${migration.version}`);
        }
        if (checksumMismatch && RECOVERABLE_MIGRATION_VERSIONS.has(migration.version)) {
          await client.query(migration.sql);
          await client.query('UPDATE schema_migrations SET checksum = $1 WHERE version = $2', [
            migration.checksum,
            migration.version
          ]);
        }
        continue;
      }

      // These data updates fire the supplier revision trigger for many rows.
      // Take the same lock as live supplier writes before acquiring row locks.
      const supplierPriceMigration = ['117', '118', '119'].includes(migration.version);
      let statementTimeout: string | undefined;
      try {
        if (supplierPriceMigration) {
          const setting = await client.query<{ statement_timeout: string }>(
            'SHOW statement_timeout'
          );
          statementTimeout = setting.rows[0]!.statement_timeout;
          await client.query("SELECT set_config('statement_timeout', '120s', false)");
          await client.query("SELECT pg_advisory_lock(hashtext('supplier-state'))");
        }
        await client.query(migration.sql);
        await client.query(
          'INSERT INTO schema_migrations (version, name, checksum) VALUES ($1, $2, $3)',
          [migration.version, migration.name, migration.checksum]
        );
      } finally {
        if (supplierPriceMigration) {
          await client.query("SELECT pg_advisory_unlock(hashtext('supplier-state'))");
          if (statementTimeout !== undefined) {
            await client.query("SELECT set_config('statement_timeout', $1, false)", [
              statementTimeout
            ]);
          }
        }
      }
    }

    return migrationStatus(pool);
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_ID]).catch(() => undefined);
    client.release();
  }
}

async function ensureHistoryTable(client: Pick<pg.Pool | pg.PoolClient, 'query'>): Promise<void> {
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version text PRIMARY KEY,
      name text NOT NULL,
      checksum text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )
  `);
}
