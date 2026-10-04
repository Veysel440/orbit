import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import postgres, { type Sql } from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { MigrationPlanError } from '../../src/migrations/parse.js';
import {
  appliedVersions,
  loadMigrations,
  migrateDown,
  migrateUp,
  migrationStatus,
} from '../../src/migrations/runner.js';
import { MIGRATIONS_DIR } from '../../src/paths.js';
import { APP_ROLE } from '../../src/rls.js';
import { createTestDatabase, resolveTestDbUrls } from './env.js';

/**
 * Runner testleri kendi veritabanında (orbit_test_runner) çalışır: schema_migrations tablosunu
 * kirletmesin ve geçici migration klasörü gerçek MIGRATIONS_DIR ile çakışmasın.
 */
describe('migration runner (real Postgres)', () => {
  const urls = resolveTestDbUrls('orbit_test_runner');
  let sql: Sql;
  let dir: string;

  const write = (name: string, content: string) => writeFileSync(join(dir, name), content);
  const tableExists = async (table: string) => {
    const [row] = await sql<{ exists: boolean }[]>`
      SELECT to_regclass(${`public.${table}`}) IS NOT NULL AS exists`;
    return row?.exists ?? false;
  };

  beforeAll(async () => {
    const maintenance = postgres(urls.maintenance, { max: 1, onnotice: () => undefined });
    try {
      await maintenance.unsafe(`DROP DATABASE IF EXISTS "${urls.dbName}" WITH (FORCE)`);
      await maintenance.unsafe(`CREATE DATABASE "${urls.dbName}"`);
    } finally {
      await maintenance.end({ timeout: 5 });
    }
    sql = postgres(urls.migrator, { max: 1, onnotice: () => undefined });
    dir = mkdtempSync(join(tmpdir(), 'orbit-migrations-'));
  });

  afterAll(async () => {
    await sql.end({ timeout: 5 });
    rmSync(dir, { recursive: true, force: true });
  });

  it('applies pending migrations in order and records them', async () => {
    write('0001_first.sql', '-- up\nCREATE TABLE t1 (id int);\n-- down\nDROP TABLE t1;\n');
    write('0002_second.sql', '-- up\nCREATE TABLE t2 (id int);\n-- down\nDROP TABLE t2;\n');

    const applied = await migrateUp(sql, { dir });

    expect(applied.map((m) => m.fileName)).toEqual(['0001_first.sql', '0002_second.sql']);
    expect(await appliedVersions(sql)).toEqual([1, 2]);
    expect(await tableExists('t1')).toBe(true);
    expect(await tableExists('t2')).toBe(true);
  });

  it('is idempotent: a second run applies nothing', async () => {
    expect(await migrateUp(sql, { dir })).toEqual([]);
    const status = await migrationStatus(sql, { dir });
    expect(status.applied.map((m) => m.version)).toEqual([1, 2]);
    expect(status.pending).toEqual([]);
  });

  it('rolls back a failing migration atomically (no table, no record)', async () => {
    write(
      '0003_broken.sql',
      '-- up\nCREATE TABLE t3 (id int);\nINSERT INTO t3 VALUES (1);\nSELECT 1/0;\n-- down\nDROP TABLE t3;\n',
    );

    await expect(migrateUp(sql, { dir })).rejects.toThrow(/division by zero/);

    expect(await tableExists('t3')).toBe(false);
    expect(await appliedVersions(sql)).toEqual([1, 2]);
    rmSync(join(dir, '0003_broken.sql'));
  });

  it('rolls back the latest migrations with down, newest first', async () => {
    const reverted = await migrateDown(sql, { dir, steps: 1 });

    expect(reverted.map((m) => m.version)).toEqual([2]);
    expect(await tableExists('t2')).toBe(false);
    expect(await tableExists('t1')).toBe(true);
    expect(await appliedVersions(sql)).toEqual([1]);
  });

  it('re-applies a rolled back migration', async () => {
    expect((await migrateUp(sql, { dir })).map((m) => m.version)).toEqual([2]);
    expect(await tableExists('t2')).toBe(true);
  });

  it('runs "-- transaction: false" migrations outside a transaction (CREATE INDEX CONCURRENTLY)', async () => {
    write(
      '0003_concurrent_index.sql',
      '-- transaction: false\n-- up\nCREATE INDEX CONCURRENTLY t1_id ON t1 (id);\n-- down\nDROP INDEX CONCURRENTLY t1_id;\n',
    );

    const applied = await migrateUp(sql, { dir });
    expect(applied.map((m) => m.version)).toEqual([3]);
    const [idx] = await sql<{ indexname: string }[]>`
      SELECT indexname FROM pg_indexes WHERE tablename = 't1' AND indexname = 't1_id'`;
    expect(idx?.indexname).toBe('t1_id');

    await migrateDown(sql, { dir, steps: 1 });
    expect(await appliedVersions(sql)).toEqual([1, 2]);
    rmSync(join(dir, '0003_concurrent_index.sql'));
  });

  it('refuses to run when an applied migration file has disappeared', async () => {
    rmSync(join(dir, '0002_second.sql'));
    try {
      await expect(migrateUp(sql, { dir })).rejects.toBeInstanceOf(MigrationPlanError);
    } finally {
      write('0002_second.sql', '-- up\nCREATE TABLE t2 (id int);\n-- down\nDROP TABLE t2;\n');
    }
  });
});

/**
 * BL-26: gerçek `migrations/` klasörünün down bölümleri hiç koşmadı. Kendi DB'sinde (orbit_test_roundtrip,
 * sentetik runner DB'sinden ayrı — versiyon numaraları çakışmasın) up → down(hepsi) → up. Migration sayısı
 * dizinden okunur (sabit yazılmaz): 0004+ eklendiğinde test kendiliğinden kapsar.
 */
describe('real migrations round-trip (up → down(all) → up)', () => {
  const urls = resolveTestDbUrls('orbit_test_roundtrip');
  const dir = MIGRATIONS_DIR;
  let sql: Sql;
  /** Dizindeki migration versiyonları (artan). */
  let versions: number[];

  /** public şemadaki tablo → sütun listesi; şema kimliğinin serileştirilmiş hali. */
  const schemaSnapshot = async () => {
    const rows = await sql<{ table_name: string; column_name: string }[]>`
      SELECT table_name, column_name
      FROM information_schema.columns
      WHERE table_schema = 'public'
      ORDER BY table_name, column_name`;
    return rows.map((r) => `${r.table_name}.${r.column_name}`);
  };
  const publicTables = async () => {
    const rows = await sql<{ relname: string }[]>`
      SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') ORDER BY c.relname`;
    return rows.map((r) => r.relname);
  };
  const publicFunctions = async () => {
    const rows = await sql<{ proname: string }[]>`
      SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' ORDER BY p.proname`;
    return rows.map((r) => r.proname);
  };
  /**
   * orbit_app'in public şemadaki hakları (sıralı): tablo düzeyi `tablo.HAK` (role_table_grants) + YALNIZCA sütun
   * düzeyinde verilmiş haklar `tablo.sütun.HAK` (column_privileges'tan tablo düzeyi hakkın her sütuna yansıyan kopyası
   * çıkarılır). Down'ın geride bıraktığı ya da up'ın eksik/fazla verdiği hak (BL-18) bu listede görünür.
   */
  const appGrants = async () => {
    const rows = await sql<{ entry: string }[]>`
      SELECT (t.table_name::text || '.' || t.privilege_type::text) AS entry
      FROM information_schema.role_table_grants t
      WHERE t.grantee = ${APP_ROLE} AND t.table_schema = 'public'
      UNION ALL
      SELECT (c.table_name::text || '.' || c.column_name::text || '.' || c.privilege_type::text)
      FROM information_schema.column_privileges c
      WHERE c.grantee = ${APP_ROLE} AND c.table_schema = 'public'
        AND NOT EXISTS (
          SELECT 1 FROM information_schema.role_table_grants t
          WHERE t.grantee = c.grantee AND t.table_schema = c.table_schema
            AND t.table_name = c.table_name AND t.privilege_type = c.privilege_type
        )`;
    return rows.map((r) => r.entry).sort();
  };
  const ofProcessedEvents = (entry: string) => entry.startsWith('processed_events.');

  beforeAll(async () => {
    await createTestDatabase(urls.dbName, { migrate: false });
    sql = postgres(urls.migrator, { max: 1, onnotice: () => undefined });
    versions = (await loadMigrations(dir)).map((m) => m.version);
  });

  /** Her test boş şemadan başlar (`--sequence.shuffle` güvenli): önceki testin uyguladığı migration'lar geri alınır. */
  beforeEach(async () => {
    const applied = await appliedVersions(sql);
    if (applied.length > 0) await migrateDown(sql, { dir, steps: applied.length });
  });

  afterAll(() => sql.end({ timeout: 5 }));

  it('every real migration survives up → down(all) → up: same versions, same schema, nothing left behind', async () => {
    // Arrange (beforeEach: boş şema)
    expect(versions.length).toBeGreaterThanOrEqual(3);

    // Act 1: up
    const firstUp = await migrateUp(sql, { dir });
    const firstSchema = await schemaSnapshot();
    const tablesAfterUp = await publicTables();
    const grantsAfterUp = await appGrants();

    // Act 2: down (tüm adımlar, yeniden eskiye)
    const reverted = await migrateDown(sql, { dir, steps: versions.length });
    const versionsAfterDown = await appliedVersions(sql);
    const tablesAfterDown = await publicTables();
    const functionsAfterDown = await publicFunctions();
    const grantsAfterDown = await appGrants();

    // Act 3: tekrar up
    const secondUp = await migrateUp(sql, { dir });

    // Assert
    expect({
      firstUp: firstUp.map((m) => m.version),
      tablesAfterUp:
        tablesAfterUp.includes('permission_grants') && tablesAfterUp.includes('sessions'),
      // pozitif kontrol: yardımcı sütun düzeyi hakkı (0001: UPDATE (published_at)) görüyor
      outboxColumnGrantAfterUp: grantsAfterUp.includes('outbox_events.published_at.UPDATE'),
      // BL-18: idempotency defteri append-only (0007: REVOKE UPDATE, DELETE)
      processedEventsGrantsAfterUp: grantsAfterUp.filter(ofProcessedEvents),
      reverted: reverted.map((m) => m.version),
      versionsAfterDown,
      tablesAfterDown,
      functionsAfterDown,
      grantsAfterDown,
      secondUp: secondUp.map((m) => m.version),
      versionsAfterSecondUp: await appliedVersions(sql),
      schemaAfterSecondUp: await schemaSnapshot(),
      grantsAfterSecondUp: await appGrants(),
    }).toEqual({
      firstUp: versions,
      tablesAfterUp: true,
      outboxColumnGrantAfterUp: true,
      processedEventsGrantsAfterUp: ['processed_events.INSERT', 'processed_events.SELECT'],
      reverted: [...versions].reverse(),
      versionsAfterDown: [],
      tablesAfterDown: ['schema_migrations'],
      functionsAfterDown: [],
      grantsAfterDown: [],
      secondUp: versions,
      versionsAfterSecondUp: versions,
      schemaAfterSecondUp: firstSchema,
      grantsAfterSecondUp: grantsAfterUp,
    });
  });

  it('0007 down restores orbit_app UPDATE/DELETE on processed_events, up revokes them again', async () => {
    // Arrange — boş şemadan (beforeEach) tüm migration'lar; 0007 yoksa açık mesajla düş (BL-18 migration'ı bekleniyor)
    await migrateUp(sql, { dir });
    const applied = await appliedVersions(sql);
    expect(
      applied,
      '0007 migration dosyası yok: BL-18 processed_events append-only (REVOKE UPDATE, DELETE) bekleniyor',
    ).toContain(7);
    // 0006'ya inmek için geri alınacak adım = 7 ve üstü uygulanmış versiyon sayısı (0008+ eklense de doğru kalır)
    const stepsDownTo6 = applied.filter((version) => version >= 7).length;

    // Act 1: 0006'ya in
    await migrateDown(sql, { dir, steps: stepsDownTo6 });
    const versionsAt6 = await appliedVersions(sql);
    const grantsAt6 = (await appGrants()).filter(ofProcessedEvents);

    // Act 2: tekrar up
    await migrateUp(sql, { dir });
    const grantsAfterUp = (await appGrants()).filter(ofProcessedEvents);

    // Assert
    expect({ versionsAt6, grantsAt6, grantsAfterUp }).toEqual({
      versionsAt6: applied.filter((version) => version <= 6),
      grantsAt6: [
        'processed_events.DELETE',
        'processed_events.INSERT',
        'processed_events.SELECT',
        'processed_events.UPDATE',
      ],
      grantsAfterUp: ['processed_events.INSERT', 'processed_events.SELECT'],
    });
  });
});
