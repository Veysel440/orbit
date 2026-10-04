import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { Sql, TransactionSql } from 'postgres';

import {
  type AppliedMigration,
  type ChecksumDrift,
  type Migration,
  MigrationChecksumError,
  MigrationPlanError,
  diffChecksums,
  pad,
  parseMigration,
  parseMigrationFileName,
  planDown,
  planUp,
  verifyAppliedChecksums,
} from './parse.js';

/** Hem havuz bağlantısı hem de transaction içi bağlantı üzerinde çalışan sorgu yürütücü. */
type Executor = Sql | TransactionSql;

/**
 * Aynı anda iki migrator çalışmasın diye kullanılan advisory lock anahtarı (rastgele sabit). `migrations/README.md`
 * istisna prosedürünün SQL'i aynı anahtarı elle yazar — `migration-checksum-lock.test.ts` eşliği kilitler.
 */
export const MIGRATION_LOCK_KEY = 7_265_100_001;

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
/** Yeni DB'de defter tablosu (checksum sütunuyla). Yalnızca `prepareLedger` çağırır — eski tabloyu yükseltmez. */
async function ensureMigrationsTable(sql: Sql): Promise<void> {
  await sql`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version    integer PRIMARY KEY,
      name       text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now(),
      checksum   text
    )
  `;
}

interface LedgerShape {
  hasTable: boolean;
  hasChecksumColumn: boolean;
}

/** Katalog okuması (kilit yok): defter tablosu ve BL-177 `checksum` sütunu var mı. */
async function ledgerShape(sql: Sql): Promise<LedgerShape> {
  const [row] = await sql<{ has_table: boolean; has_checksum_column: boolean }[]>`
    SELECT to_regclass('schema_migrations') IS NOT NULL AS has_table,
           EXISTS (
             SELECT 1 FROM pg_attribute
             WHERE attrelid = to_regclass('schema_migrations') AND attname = 'checksum' AND NOT attisdropped
           ) AS has_checksum_column`;
  return {
    hasTable: row?.has_table ?? false,
    hasChecksumColumn: row?.has_checksum_column ?? false,
  };
}

/**
 * Uygulanmış satırlar (artan) — salt okunur: tablo yoksa `[]`, BL-177 öncesi tabloda checksum'lar `null`. Hiçbir şey
 * yaratmaz/eklemez (`status` boş DB'de de yazmaz; A7a review).
 */
export async function appliedRecords(sql: Sql): Promise<AppliedMigration[]> {
  const shape = await ledgerShape(sql);
  if (!shape.hasTable) return [];
  if (!shape.hasChecksumColumn) {
    const rows = await sql<
      { version: number }[]
    >`SELECT version FROM schema_migrations ORDER BY version`;
    return rows.map((row) => ({ version: row.version, checksum: null }));
  }
  const rows = await sql<AppliedMigration[]>`
    SELECT version, checksum FROM schema_migrations ORDER BY version`;
  return rows.map((row) => ({ version: row.version, checksum: row.checksum }));
}

export async function appliedVersions(sql: Sql): Promise<number[]> {
  return (await appliedRecords(sql)).map((row) => row.version);
}

export interface MigrationStatus {
  applied: Migration[];
  pending: Migration[];
  /** Uygulandıktan sonra dosyası değişmiş migration'lar (up/down bunlarla çalışmaz). */
  drifted: ChecksumDrift[];
  /** Uygulanmış ama checksum'ı henüz kaydedilmemiş (BL-177 öncesi) — sonraki up/down kaydeder. */
  unrecorded: Migration[];
}

/** Salt okunur: DB'ye hiçbir şey yazmaz. */
export async function migrationStatus(
  sql: Sql,
  options: MigrationRunOptions,
): Promise<MigrationStatus> {
  const available = await loadMigrations(options.dir);
  const records = await appliedRecords(sql);
  const applied = new Set(records.map((row) => row.version));
  return {
    applied: available.filter((m) => applied.has(m.version)),
    pending: planUp(available, [...applied]),
    ...diffChecksums(available, records),
  };
}

/**
 * Defteri yazılabilir hale getirir — yalnızca doğrulama ve plan geçtikten SONRA çağrılır. Tablo yoksa yaratılır;
 * BL-177 öncesi tabloya `checksum` sütunu eklenir. ALTER — `IF NOT EXISTS` dahil — sütun zaten varken bile ACCESS
 * EXCLUSIVE alır ve açık bir okuyucunun arkasında bekleyip arkasındaki SELECT'leri kuyruğa sokar (ölçüldü, A7a) →
 * yalnızca katalog "yok" derse, advisory kilidin altında ve `lock_timeout` ile. Katalog burada YENİDEN okunur
 * (`appliedRecords`'tan sonra eşzamanlı bir runner sütunu eklemiş olabilir; eski bilgiyle koşulsuz ALTER olmasın).
 */
async function prepareLedger(sql: Sql): Promise<void> {
  const shape = await ledgerShape(sql);
  if (!shape.hasTable) await ensureMigrationsTable(sql);
  if (shape.hasTable && !shape.hasChecksumColumn) {
    await sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(${MIGRATION_LOCK_KEY})`;
      await tx`SET LOCAL lock_timeout = '5s'`;
      await tx`ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS checksum text`;
    });
  }
}

/**
 * Checksum'ı olmayan uygulanmış satırları şimdiki dosyayla doldurur — ilk görüşte güven (TOFU): bu kayıttan önceki
 * düzenleme yakalanamaz. Satır 0 etkilenirse kayıt kilit altında yeniden okunur (A7a review): eşzamanlı başka bir runner
 * farklı checksum yazmışsa `MigrationChecksumError`, satır silinmişse (eşzamanlı `down`) `MigrationPlanError` — bayat
 * planla devam edilmez; aynı checksum zaten yazılmışsa sessiz no-op. Hepsi tek tx: hata → kısmi kayıt yok.
 * Dışa açık yalnızca testi için (`src/index.ts` export etmez).
 */
export async function recordChecksums(
  sql: Sql,
  unrecorded: readonly Migration[],
  logger: MigrationLogger,
): Promise<void> {
  if (unrecorded.length === 0) return;
  const recorded: Migration[] = [];
  await sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(${MIGRATION_LOCK_KEY})`;
    for (const migration of unrecorded) {
      const updated = await tx`
        UPDATE schema_migrations SET checksum = ${migration.checksum}
        WHERE version = ${migration.version} AND checksum IS NULL`;
      if (updated.count === 1) {
        recorded.push(migration);
        continue;
      }
      const [row] = await tx<{ checksum: string | null }[]>`
        SELECT checksum FROM schema_migrations WHERE version = ${migration.version}`;
      if (!row) {
        throw new MigrationPlanError(
          `schema_migrations changed concurrently: ${migration.fileName} is no longer applied; run the migrator again`,
        );
      }
      if (row.checksum !== null && row.checksum !== migration.checksum) {
        throw new MigrationChecksumError([
          {
            version: migration.version,
            fileName: migration.fileName,
            recorded: row.checksum,
            actual: migration.checksum,
          },
        ]);
      }
    }
  });
  for (const migration of recorded) logger.info(`checksum recorded: ${migration.fileName}`);
}

/**
 * Önce oku → doğrula + planla (saf; değişmiş dosya `MigrationChecksumError`, plan hatası `MigrationPlanError`) → ancak
 * sonra defteri hazırla (DDL) ve eksik checksum'ları kaydet (DML). Hata hâlinde DB'ye hiçbir şey yazılmaz (A7a review).
 */
async function verifyPlanAndRecord(
  sql: Sql,
  available: readonly Migration[],
  logger: MigrationLogger,
  plan: (versions: readonly number[]) => Migration[],
): Promise<Migration[]> {
  const records = await appliedRecords(sql);
  const unrecorded = verifyAppliedChecksums(available, records);
  const planned = plan(records.map((row) => row.version));
  await prepareLedger(sql);
  await recordChecksums(sql, unrecorded, logger);
  return planned;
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
  const pending = await verifyPlanAndRecord(sql, available, logger, (versions) =>
    planUp(available, versions),
  );

  for (const migration of pending) {
    logger.info(`↑ ${migration.fileName}${migration.transactional ? '' : ' (no transaction)'}`);
    await runStatements(sql, migration, migration.up, async (tx) => {
      await tx`
        INSERT INTO schema_migrations (version, name, checksum)
        VALUES (${migration.version}, ${migration.name}, ${migration.checksum})`;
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
  const toRevert = await verifyPlanAndRecord(sql, available, logger, (versions) =>
    planDown(available, versions, options.steps ?? 1),
  );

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
