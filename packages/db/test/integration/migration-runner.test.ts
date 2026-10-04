import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import postgres, { type Sql } from 'postgres';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  type Migration,
  MigrationChecksumError,
  MigrationPlanError,
} from '../../src/migrations/parse.js';
import {
  type MigrationLogger,
  appliedRecords,
  appliedVersions,
  loadMigrations,
  migrateDown,
  migrateUp,
  migrationStatus,
  recordChecksums,
} from '../../src/migrations/runner.js';
import { MIGRATIONS_DIR } from '../../src/paths.js';
import { APP_ROLE } from '../../src/rls.js';
import { createTestDatabase, resolveTestDbUrls } from './env.js';

/**
 * BL-177 bağımsız oracle'ı (üretim `migrationChecksum`'ı çağrılmaz): testlerin yazdığı dosyalar LF ve BOM'suz →
 * normalize checksum = içeriğin düz sha256'sı.
 */
const sha256Hex = (content: string) => createHash('sha256').update(content, 'utf8').digest('hex');
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

/** `schema_migrations` satırları (version, checksum) — postgres.js RowList'i düz nesnelere çevrilir. */
const checksumRows = async (sql: Sql) => {
  const rows = await sql<{ version: number; checksum: string | null }[]>`
    SELECT version, checksum FROM schema_migrations ORDER BY version`;
  return rows.map(({ version, checksum }) => ({ version, checksum }));
};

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
 * BL-177: runner uygulanan her migration dosyasının sha256'sını `schema_migrations.checksum`'da tutar; uygulanmış bir
 * dosya sonradan değişmişse up/down HİÇBİR ifade koşmadan `MigrationChecksumError` ile reddeder. Kendi DB'si
 * (`orbit_test_runner_checksum`; `_test` koruması + `orbit_test*` adlandırması) ve test başına geçici klasör: yukarıdaki
 * sıralı bloğun adım zincirine dokunmaz. Her test durumunu kendisi kurar, `afterEach` bu bloğun yarattığı her şeyi
 * (`schema_migrations` dahil — "eski DB" testi sütunu düşürür) siler → sıra bağımsız (`--sequence.shuffle`).
 */
describe('migration runner checksums (BL-177, real Postgres)', () => {
  const urls = resolveTestDbUrls('orbit_test_runner_checksum');
  const FIRST = '-- up\nCREATE TABLE c1 (id int);\n-- down\nDROP TABLE c1;\n';
  const SECOND = '-- up\nCREATE TABLE c2 (id int);\n-- down\nDROP TABLE c2;\n';
  const THIRD = '-- up\nCREATE TABLE c3 (id int);\n-- down\nDROP TABLE c3;\n';
  /** Tx dışı yol: kayıt `record(sql)` ile ayrı yazılır — checksum orada da yazılmalı. */
  const THIRD_CONCURRENT =
    '-- transaction: false\n-- up\nCREATE INDEX CONCURRENTLY c1_id ON c1 (id);\n-- down\nDROP INDEX CONCURRENTLY c1_id;\n';
  /** Uygulandıktan sonra eklenen tek yorum satırı — BL-177'deki 0004 düzenlemesinin en küçük hali. */
  const FIRST_EDITED = `-- edited after it was applied\n${FIRST}`;
  /** Down bölümü düzenlenmiş 0002 (bugünkü runner bu "yeni" down'ı koşar). */
  const SECOND_EDITED = SECOND.replace(
    'DROP TABLE c2;',
    'DROP TABLE c2; -- edited after it was applied',
  );
  const RECORDED_PREFIX = 'checksum recorded:';
  const TIMED_OUT = 'timed out';
  let sql: Sql;
  let dir: string;

  const write = (name: string, content: string) => writeFileSync(join(dir, name), content);
  const tableExists = async (table: string) => {
    const [row] = await sql<{ exists: boolean }[]>`
      SELECT to_regclass(${`public.${table}`}) IS NOT NULL AS exists`;
    return row?.exists ?? false;
  };
  const checksumColumnExists = async () => {
    const [row] = await sql<{ exists: boolean }[]>`
      SELECT EXISTS (
        SELECT 1 FROM pg_attribute
        WHERE attrelid = 'public.schema_migrations'::regclass AND attname = 'checksum' AND NOT attisdropped
      ) AS exists`;
    return row?.exists ?? false;
  };
  /** Logger satırlarını toplar; `recorded()` yalnızca TOFU kayıt satırlarını döner. */
  const captureLogger = () => {
    const lines: string[] = [];
    const logger: MigrationLogger = { info: (message) => void lines.push(message) };
    return { logger, recorded: () => lines.filter((line) => line.startsWith(RECORDED_PREFIX)) };
  };
  /** Sonucu (başarı/ret) yakalar: DB durumu hata tipinden ÖNCE assert edilsin, bugünkü sessiz başarı diff'te görünsün. */
  const settle = async <T>(promise: Promise<T>): Promise<PromiseSettledResult<T>> => {
    try {
      return { status: 'fulfilled', value: await promise };
    } catch (reason) {
      return { status: 'rejected', reason };
    }
  };
  const rejectionOf = (outcome: PromiseSettledResult<unknown>): unknown =>
    outcome.status === 'rejected' ? (outcome.reason as unknown) : undefined;
  /** `promise` `ms` içinde bitmezse `TIMED_OUT` döner (bekleyen promise iptal edilmez; çağıran boşaltır). */
  const withinMs = async <T>(promise: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
      timer = setTimeout(() => resolve(TIMED_OUT), ms);
    });
    try {
      return await Promise.race([promise, timeout]);
    } finally {
      clearTimeout(timer);
    }
  };
  /** Bu bloğun yarattığı her şey; DROP TABLE c1 `c1_id` index'ini de götürür. */
  const resetDatabase = () => sql.unsafe('DROP TABLE IF EXISTS schema_migrations, c1, c2, c3');

  beforeAll(async () => {
    await createTestDatabase(urls.dbName, { migrate: false });
    sql = postgres(urls.migrator, { max: 1, onnotice: () => undefined });
  });

  beforeEach(async () => {
    await resetDatabase();
    dir = mkdtempSync(join(tmpdir(), 'orbit-migrations-checksum-'));
    write('0001_first.sql', FIRST);
    write('0002_second.sql', SECOND);
  });

  afterEach(async () => {
    rmSync(dir, { recursive: true, force: true });
    await resetDatabase();
  });

  afterAll(() => sql.end({ timeout: 5 }));

  it('records the sha256 of every applied file in schema_migrations.checksum, on the transactional and "-- transaction: false" paths', async () => {
    // Arrange
    write('0003_third_index.sql', THIRD_CONCURRENT);

    // Act
    await migrateUp(sql, { dir });

    // Assert
    expect(await checksumRows(sql)).toEqual([
      { version: 1, checksum: sha256Hex(FIRST) },
      { version: 2, checksum: sha256Hex(SECOND) },
      { version: 3, checksum: sha256Hex(THIRD_CONCURRENT) },
    ]);
  });

  it('appliedRecords returns version and checksum in ascending order, null for a row recorded without checksum', async () => {
    // Arrange
    await migrateUp(sql, { dir });
    await sql`UPDATE schema_migrations SET checksum = NULL WHERE version = 1`;

    // Act
    const records = await appliedRecords(sql);

    // Assert
    expect(records).toEqual([
      { version: 1, checksum: null },
      { version: 2, checksum: sha256Hex(SECOND) },
    ]);
  });

  it('refuses migrateUp with MigrationChecksumError when an applied file was modified, and applies no pending migration', async () => {
    // Arrange — 0001 + 0002 uygulandı; sonra 0001'e yorum eklendi ve yeni bekleyen 0003 yazıldı
    await migrateUp(sql, { dir });
    write('0001_first.sql', FIRST_EDITED);
    write('0003_third.sql', THIRD);

    // Act
    const outcome = await settle(migrateUp(sql, { dir }));

    // Assert — önce DB durumu (0003 koşmadı), sonra hata tipi ve drift ayrıntısı
    expect({
      outcome: outcome.status,
      c3Exists: await tableExists('c3'),
      versions: await appliedVersions(sql),
    }).toEqual({ outcome: 'rejected', c3Exists: false, versions: [1, 2] });
    const error = rejectionOf(outcome);
    expect(error).toBeInstanceOf(MigrationChecksumError);
    expect((error as MigrationChecksumError).drifted).toEqual([
      {
        version: 1,
        fileName: '0001_first.sql',
        recorded: sha256Hex(FIRST),
        actual: sha256Hex(FIRST_EDITED),
      },
    ]);
  });

  it.each([
    ['the migration being rolled back', 2, '0002_second.sql', SECOND, SECOND_EDITED],
    ['an earlier applied migration', 1, '0001_first.sql', FIRST, FIRST_EDITED],
  ])(
    'refuses migrateDown with MigrationChecksumError when %s was modified, running no down statement',
    async (_, version, fileName, original, edited) => {
      // Arrange
      await migrateUp(sql, { dir });
      write(fileName, edited);

      // Act
      const outcome = await settle(migrateDown(sql, { dir, steps: 1 }));

      // Assert — önce DB durumu (0002'nin down'ı koşmadı), sonra hata tipi ve drift ayrıntısı
      expect({
        outcome: outcome.status,
        c2Exists: await tableExists('c2'),
        versions: await appliedVersions(sql),
      }).toEqual({ outcome: 'rejected', c2Exists: true, versions: [1, 2] });
      const error = rejectionOf(outcome);
      expect(error).toBeInstanceOf(MigrationChecksumError);
      expect((error as MigrationChecksumError).drifted).toEqual([
        { version, fileName, recorded: sha256Hex(original), actual: sha256Hex(edited) },
      ]);
    },
  );

  it('upgrades a pre-checksum schema_migrations: adds the column, records every applied file once and logs each', async () => {
    // Arrange — checksum'sız eski DB: 0001 + 0002 uygulanmış, sütun yok (bugünkü runner'da zaten yok → DROP no-op)
    await migrateUp(sql, { dir });
    await sql`ALTER TABLE schema_migrations DROP COLUMN IF EXISTS checksum`;
    const firstLog = captureLogger();
    const secondLog = captureLogger();

    // Act 1: yeni runner'la ilk koşu (bekleyen iş yok)
    const firstRun = await migrateUp(sql, { dir, logger: firstLog.logger });

    // Assert 1
    expect({
      firstRun,
      columnAdded: await checksumColumnExists(),
      recordedLines: firstLog.recorded(),
    }).toEqual({
      firstRun: [],
      columnAdded: true,
      recordedLines: [`${RECORDED_PREFIX} 0001_first.sql`, `${RECORDED_PREFIX} 0002_second.sql`],
    });
    expect(await checksumRows(sql)).toEqual([
      { version: 1, checksum: sha256Hex(FIRST) },
      { version: 2, checksum: sha256Hex(SECOND) },
    ]);

    // Act 2: ikinci koşu — kayıt bir kez yapılır
    const secondRun = await migrateUp(sql, { dir, logger: secondLog.logger });

    // Assert 2
    expect({ secondRun, recordedLines: secondLog.recorded() }).toEqual({
      secondRun: [],
      recordedLines: [],
    });
  });

  it('upgrading a pre-checksum DB with a pending migration adds the column before the first INSERT and stores its checksum', async () => {
    // Arrange — eski DB (0001 + 0002, sütun yok) + aynı deploy'da gelen yeni 0003
    await migrateUp(sql, { dir });
    await sql`ALTER TABLE schema_migrations DROP COLUMN IF EXISTS checksum`;
    write('0003_third.sql', THIRD);
    const log = captureLogger();

    // Act
    const applied = await settle(migrateUp(sql, { dir, logger: log.logger }));

    // Assert — 0003 INSERT'te checksum'la yazılır (TOFU satırı yalnızca önceden uygulanmışlar için)
    expect({
      applied: applied.status === 'fulfilled' ? applied.value.map((m) => m.version) : applied,
      columnAdded: await checksumColumnExists(),
      recordedLines: log.recorded(),
    }).toEqual({
      applied: [3],
      columnAdded: true,
      recordedLines: [`${RECORDED_PREFIX} 0001_first.sql`, `${RECORDED_PREFIX} 0002_second.sql`],
    });
    expect(await checksumRows(sql)).toEqual([
      { version: 1, checksum: sha256Hex(FIRST) },
      { version: 2, checksum: sha256Hex(SECOND) },
      { version: 3, checksum: sha256Hex(THIRD) },
    ]);
  });

  it('does not wait behind an open reader of schema_migrations when the checksum column already exists (no unconditional ALTER)', async () => {
    // Arrange — güncel şema, bekleyen iş yok; ayrı bağlantıda schema_migrations'ı okuyan açık tx (AccessShareLock)
    await migrateUp(sql, { dir });
    const reader = postgres(urls.migrator, { max: 1, onnotice: () => undefined });
    const held = await reader.reserve();
    let run: Promise<Migration[]> | undefined;
    try {
      await held`BEGIN`;
      await held`SELECT count(*) FROM schema_migrations`;

      // Act
      run = migrateUp(sql, { dir });
      const result = await withinMs(run, 2_000);

      // Assert
      expect(
        result,
        "migrateUp açık bir okuma tx'inin arkasında 2 s bekledi: sütun varken ALTER TABLE koşulsuz çalışıyor " +
          '(AccessExclusive) — önce pg_attribute kontrolü, ALTER yalnızca sütun yoksa',
      ).toEqual([]);
    } finally {
      await held`ROLLBACK`;
      held.release();
      // zaman aşımında bekleyen migrateUp kilit bırakılınca biter; bağlantı sonraki teste meşgul geçmesin
      await run?.catch(() => undefined);
      await reader.end({ timeout: 5 });
    }
  });

  it('migrationStatus reports drifted and unrecorded files without throwing or writing to the database', async () => {
    // Arrange — 0001 uygulandıktan sonra düzenlendi; 0002'nin checksum'ı yok (checksum öncesi kayıt)
    await migrateUp(sql, { dir });
    write('0001_first.sql', FIRST_EDITED);
    await sql`UPDATE schema_migrations SET checksum = NULL WHERE version = 2`;

    // Act
    const status = await migrationStatus(sql, { dir });

    // Assert — status salt okunur: NULL satır NULL kalır, kayıtlı checksum değişmez
    expect({
      applied: status.applied.map((m) => m.version),
      pending: status.pending.map((m) => m.version),
      drifted: status.drifted,
      unrecorded: status.unrecorded.map((m) => m.fileName),
      rowsAfter: await checksumRows(sql),
    }).toEqual({
      applied: [1, 2],
      pending: [],
      drifted: [
        {
          version: 1,
          fileName: '0001_first.sql',
          recorded: sha256Hex(FIRST),
          actual: sha256Hex(FIRST_EDITED),
        },
      ],
      unrecorded: ['0002_second.sql'],
      rowsAfter: [
        { version: 1, checksum: sha256Hex(FIRST) },
        { version: 2, checksum: null },
      ],
    });
  });

  it('migrationStatus on an empty database creates nothing — status never writes, not even the ledger table (A7a review)', async () => {
    // Arrange — beforeEach: schema_migrations yok

    // Act
    const status = await migrationStatus(sql, { dir });

    // Assert
    expect({
      pending: status.pending.map((m) => m.version),
      ledgerCreated: await tableExists('schema_migrations'),
    }).toEqual({ pending: [1, 2], ledgerCreated: false });
  });

  /**
   * A7a delta (db D-b, arch NIT-4): `recordChecksums`'ın "0 satır güncellendi" dalı yalnızca yarışta tetiklenir —
   * eşzamanlı runner'ın bırakacağı durum doğrudan kurulur (deterministik): satır başka checksum'la kaydedilmiş ya da
   * eşzamanlı bir `down` satırı silmiş.
   */
  it('recordChecksums: a row recorded meanwhile with another checksum (0 rows updated) fails with MigrationChecksumError and changes nothing', async () => {
    // Arrange
    await migrateUp(sql, { dir });
    const [first] = await loadMigrations(dir);
    if (!first) throw new Error('fixture: 0001 yok');
    const foreign = 'f'.repeat(64);
    await sql`UPDATE schema_migrations SET checksum = ${foreign} WHERE version = 1`;
    const log = captureLogger();

    // Act
    const outcome = await settle(recordChecksums(sql, [first], log.logger));

    // Assert
    expect({
      outcome: outcome.status,
      drifted: (rejectionOf(outcome) as MigrationChecksumError | undefined)?.drifted,
      rows: await checksumRows(sql),
      recordedLines: log.recorded(),
    }).toEqual({
      outcome: 'rejected',
      drifted: [
        { version: 1, fileName: '0001_first.sql', recorded: foreign, actual: sha256Hex(FIRST) },
      ],
      rows: [
        { version: 1, checksum: foreign },
        { version: 2, checksum: sha256Hex(SECOND) },
      ],
      recordedLines: [],
    });
  });

  it('recordChecksums: a row deleted meanwhile (concurrent down) fails loudly with MigrationPlanError instead of continuing on a stale plan', async () => {
    // Arrange
    await migrateUp(sql, { dir });
    const [, second] = await loadMigrations(dir);
    if (!second) throw new Error('fixture: 0002 yok');
    await sql`DELETE FROM schema_migrations WHERE version = 2`;

    // Act
    const outcome = await settle(recordChecksums(sql, [second], captureLogger().logger));

    // Assert
    expect({
      outcome: outcome.status,
      planError: rejectionOf(outcome) instanceof MigrationPlanError,
    }).toEqual({ outcome: 'rejected', planError: true });
  });

  it('recordChecksums: a row already recorded with the same checksum is a silent no-op (idempotent, no log line)', async () => {
    // Arrange
    await migrateUp(sql, { dir });
    const [first] = await loadMigrations(dir);
    if (!first) throw new Error('fixture: 0001 yok');
    const log = captureLogger();

    // Act
    await recordChecksums(sql, [first], log.logger);

    // Assert
    expect(log.recorded()).toEqual([]);
  });

  it('a plan error writes nothing: with an applied file missing, migrateUp neither adds the checksum column nor records checksums (A7a review)', async () => {
    // Arrange — checksum'sız eski DB (0001 + 0002), sonra 0002'nin dosyası silindi
    await migrateUp(sql, { dir });
    await sql`ALTER TABLE schema_migrations DROP COLUMN IF EXISTS checksum`;
    rmSync(join(dir, '0002_second.sql'));

    // Act
    const outcome = await settle(migrateUp(sql, { dir }));

    // Assert — önce doğrula + planla (saf), sonra yaz: plan hatasında DDL/DML yok
    expect({
      outcome: outcome.status,
      planError: rejectionOf(outcome) instanceof MigrationPlanError,
      columnAdded: await checksumColumnExists(),
    }).toEqual({ outcome: 'rejected', planError: true, columnAdded: false });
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

  it('records the checksum of every real migration file in schema_migrations on up (BL-177)', async () => {
    // Arrange (beforeEach: boş şema)
    const files = await loadMigrations(dir);
    const expected = files.map((m) => ({ version: m.version, checksum: m.checksum }));

    // Act
    await migrateUp(sql, { dir });

    // Assert — beklenen değerler gerçekten sha256 hex (undefined/boş eşleşmesi kabul edilmesin)
    expect(expected.map((row) => row.checksum)).toEqual(
      expected.map(() => expect.stringMatching(SHA256_HEX_RE)),
    );
    expect(await checksumRows(sql)).toEqual(expected);
  });
});
