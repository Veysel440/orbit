import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { Sql, TransactionSql } from 'postgres';

import {
  type Migration,
  pad,
  parseMigration,
  parseMigrationFileName,
  planDown,
  planUp,
} from './parse.js';

/** Hem havuz bağlantısı hem de transaction içi bağlantı üzerinde çalışan sorgu yürütücü. */
type Executor = Sql | TransactionSql;

/** Aynı anda iki migrator çalışmasın diye kullanılan advisory lock anahtarı (rastgele sabit). */
const MIGRATION_LOCK_KEY = 7_265_100_001;

export interface MigrationLogger {
  info(message: string): void;
}

export interface MigrationRunOptions {
  /** `migrations/` klasörünün mutlak yolu. */
  dir: string;
  logger?: MigrationLogger;
}

const silentLogger: MigrationLogger = { info: () => undefined };

export async function loadMigrations(dir: string): Promise<Migration[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = entries
    .filter((entry) => entry.isFile() && parseMigrationFileName(entry.name) !== null)
    .map((entry) => entry.name)
    .sort();

  return Promise.all(
    files.map(async (fileName) =>
      parseMigration(fileName, await readFile(join(dir, fileName), 'utf8')),
    ),
  );
}

export async function ensureMigrationsTable(sql: Sql): Promise<void> {
  await sql`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version    integer PRIMARY KEY,
      name       text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )
  `;
}

export async function appliedVersions(sql: Sql): Promise<number[]> {
  await ensureMigrationsTable(sql);
  const rows = await sql<
    { version: number }[]
  >`SELECT version FROM schema_migrations ORDER BY version`;
  return rows.map((row) => row.version);
}

export interface MigrationStatus {
  applied: Migration[];
  pending: Migration[];
}

export async function migrationStatus(
  sql: Sql,
  options: MigrationRunOptions,
): Promise<MigrationStatus> {
  const available = await loadMigrations(options.dir);
  const applied = new Set(await appliedVersions(sql));
  return {
    applied: available.filter((m) => applied.has(m.version)),
    pending: planUp(available, [...applied]),
  };
}

async function runStatements(
  sql: Sql,
  migration: Migration,
  statements: string,
  record: (tx: Executor) => Promise<void>,
) {
  if (migration.transactional) {
    await sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(${MIGRATION_LOCK_KEY})`;
      await tx.unsafe(statements);
      await record(tx);
    });
    return;
  }

  // Transaction dışı (ör. CREATE INDEX CONCURRENTLY): session lock ile korunur, kayıt ayrı yazılır.
  await sql`SELECT pg_advisory_lock(${MIGRATION_LOCK_KEY})`;
  try {
    await sql.unsafe(statements);
    await record(sql);
  } finally {
    await sql`SELECT pg_advisory_unlock(${MIGRATION_LOCK_KEY})`;
  }
}

/** Bekleyen migration'ları sırayla uygular; uygulananların listesini döner. */
export async function migrateUp(sql: Sql, options: MigrationRunOptions): Promise<Migration[]> {
  const logger = options.logger ?? silentLogger;
  const available = await loadMigrations(options.dir);
  const pending = planUp(available, await appliedVersions(sql));

  for (const migration of pending) {
    logger.info(`↑ ${migration.fileName}${migration.transactional ? '' : ' (no transaction)'}`);
    await runStatements(sql, migration, migration.up, async (tx) => {
      await tx`INSERT INTO schema_migrations (version, name) VALUES (${migration.version}, ${migration.name})`;
    });
  }

  logger.info(
    pending.length === 0 ? 'nothing to migrate' : `applied ${pending.length} migration(s)`,
  );
  return pending;
}

/** Son `steps` migration'ı geri alır; geri alınanların listesini döner. */
export async function migrateDown(
  sql: Sql,
  options: MigrationRunOptions & { steps?: number },
): Promise<Migration[]> {
  const logger = options.logger ?? silentLogger;
  const available = await loadMigrations(options.dir);
  const toRevert = planDown(available, await appliedVersions(sql), options.steps ?? 1);

  for (const migration of toRevert) {
    logger.info(`↓ ${migration.fileName}`);
    await runStatements(sql, migration, migration.down, async (tx) => {
      await tx`DELETE FROM schema_migrations WHERE version = ${migration.version}`;
    });
  }

  logger.info(
    toRevert.length === 0 ? 'nothing to roll back' : `rolled back ${toRevert.length} migration(s)`,
  );
  return toRevert;
}

export function describe(migration: Migration): string {
  return `${pad(migration.version)} ${migration.name}`;
}
