import { ForbiddenError, ValidationError, uuidv7 } from '@orbit/core';
import postgres, { type Sql } from 'postgres';
import { afterEach, describe, expect, it } from 'vitest';

import { resetDatabase } from '../../src/cli/reset-core.js';
import { loadMigrations } from '../../src/migrations/runner.js';
import { MIGRATIONS_DIR } from '../../src/paths.js';
import { checkRlsCoverage, rlsViolations } from '../../src/rls.js';
import { resolveTestDbUrls, withDatabaseName } from './env.js';

/**
 * BL-22 (K-10): `resetDatabase(sql, env, log)` hedefi URL'den değil BAĞLANTININ `current_database()`'inden alır ve
 * `orbit_(dev|test)(_x)?` desenine uymayan DB'de hiçbir DDL çalıştırmaz. Yeni `public` şemasında USAGE yalnızca
 * `orbit_app`'e verilir (PUBLIC'e değil). Feda DB'ler bu dosyada migrator/bakım bağlantısıyla kurulur ve düşürülür;
 * adlar uuidv7'nin rastgele kuyruğuyla benzersizdir (paralel koşular çakışmaz). globalSetup'ın `orbit_test` DB'sine
 * dokunulmaz.
 */
const urls = resolveTestDbUrls();
const PG_OPTS = { max: 1, onnotice: () => undefined } as const;
const CONFIRMED = { NODE_ENV: 'test', ORBIT_CONFIRM_RESET: 'yes' } as const;

/** uuidv7'nin son 12 hex hanesi (rastgele kısım) — `_` içermez, desenin tek son eki olarak geçerli. */
function uniqueSuffix(): string {
  return uuidv7().replace(/-/g, '').slice(-12);
}

const created: string[] = [];
const opened: Sql[] = [];
/** Kilit tutan oturumları bırakır — test zaman aşımına düşse de afterEach önce bunları çağırır. */
const releasers: Array<() => void> = [];

async function withMaintenance<T>(fn: (sql: Sql) => Promise<T>): Promise<T> {
  const sql = postgres(urls.maintenance, PG_OPTS);
  try {
    return await fn(sql);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

/** Feda DB'yi sıfırdan kurar ve içine `guard_marker` işaret tablosunu koyar. */
async function createScratchDatabase(name: string): Promise<void> {
  await withMaintenance(async (sql) => {
    await sql.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await sql.unsafe(`CREATE DATABASE "${name}"`);
  });
  created.push(name);
  const sql = connect(withDatabaseName(urls.maintenance, name));
  await sql.unsafe('CREATE TABLE guard_marker (id integer PRIMARY KEY)');
}

function connect(url: string, options: { database?: string } = {}): Sql {
  const sql = postgres(url, { ...PG_OPTS, ...options });
  opened.push(sql);
  return sql;
}

async function tableExists(sql: Sql, name: string): Promise<boolean> {
  const [row] = await sql<
    { exists: boolean }[]
  >`SELECT to_regclass(${`public.${name}`}) IS NOT NULL AS exists`;
  return row?.exists ?? false;
}

type Settled<T> =
  { status: 'resolved'; value: T } | { status: 'rejected'; error: unknown } | { status: 'timeout' };

/** Sonsuz bekleme yerine ölçülebilir kırmızı: söz `ms` içinde sonuçlanmazsa `timeout` (red de yakalanır). */
async function settleWithin<T>(promise: Promise<T>, ms: number): Promise<Settled<T>> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<Settled<T>>((resolve) => {
    timer = setTimeout(() => resolve({ status: 'timeout' }), ms);
  });
  try {
    return await Promise.race([
      promise.then(
        (value): Settled<T> => ({ status: 'resolved', value }),
        (error: unknown): Settled<T> => ({ status: 'rejected', error }),
      ),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** `lock_timeout` reddi: zincirde SQLSTATE 55P03 ya da operatöre yönelik AppError ("açık DB oturumlarını kapat"). */
function isLockTimeoutRejection(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; current instanceof Error && depth < 8; depth += 1) {
    if ((current as { code?: unknown }).code === '55P03') return true;
    current = current.cause;
  }
  return (
    (error instanceof ForbiddenError || error instanceof ValidationError) &&
    /açık DB oturumlarını kapat/.test(error.message)
  );
}

function recordingLog(): { info(message: string): void; messages: string[] } {
  const messages: string[] = [];
  return { messages, info: (message) => void messages.push(message) };
}

afterEach(async () => {
  for (const release of releasers.splice(0)) release();
  await Promise.all(opened.splice(0).map((sql) => sql.end({ timeout: 5 })));
  const names = created.splice(0);
  await withMaintenance(async (sql) => {
    for (const name of names) await sql.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  });
});

describe('resetDatabase (BL-22 / K-10, real Postgres)', () => {
  it('resets an allowed orbit_test_* database: schema recreated, all migrations applied, USAGE granted to orbit_app and not to PUBLIC', async () => {
    // Arrange
    const name = `orbit_test_reset${uniqueSuffix()}`;
    await createScratchDatabase(name);
    const sql = connect(withDatabaseName(urls.maintenance, name));
    const expectedVersions = (await loadMigrations(MIGRATIONS_DIR)).map((m) => m.version);

    // Act
    await resetDatabase(sql, CONFIRMED, recordingLog());

    // Assert
    const applied = await sql<{ version: number }[]>`
      SELECT version FROM schema_migrations ORDER BY version`;
    const [privs] = await sql<{ app_usage: boolean; public_usage: boolean }[]>`
      SELECT has_schema_privilege('orbit_app', 'public', 'USAGE') AS app_usage,
             coalesce((SELECT bool_or(a.grantee = 0 AND a.privilege_type = 'USAGE')
                         FROM pg_namespace n, aclexplode(n.nspacl) a
                        WHERE n.nspname = 'public'), false) AS public_usage`;
    expect(await tableExists(sql, 'guard_marker')).toBe(false);
    expect(applied.map((r) => r.version)).toEqual(expectedVersions);
    expect(privs).toEqual({ app_usage: true, public_usage: false });
  });

  // db Düşük-4 (koruma): reset → migrate turu sonrası RLS sözleşmesi orbit_app gözünden bozulmamış
  it('leaves an RLS-complete schema after the reset round-trip (checkRlsCoverage via orbit_app reports no violations)', async () => {
    // Arrange
    const name = `orbit_test_reset${uniqueSuffix()}`;
    await createScratchDatabase(name);
    const sql = connect(withDatabaseName(urls.maintenance, name));
    const appSql = connect(withDatabaseName(urls.app, name));

    // Act
    await resetDatabase(sql, CONFIRMED, recordingLog());
    const reports = await checkRlsCoverage(appSql);

    // Assert
    expect(reports.length).toBeGreaterThan(0); // pozitif kontrol: katalog tabloları gördü
    expect(rlsViolations(reports)).toEqual([]);
  });

  // A5a review (security LOW + db Düşük-1): hedef kontrolü + DDL tek tx, `SET LOCAL lock_timeout = '5s'`
  it('fails with a lock timeout instead of waiting forever while another session holds a table lock, keeps the schema, and succeeds after the lock is released', async () => {
    // Arrange
    const name = `orbit_test_reset${uniqueSuffix()}`;
    await createScratchDatabase(name);
    const url = withDatabaseName(urls.maintenance, name);
    const holder = connect(url);
    const sql = connect(url);
    const probe = connect(url);
    let release: () => void = () => undefined;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    releasers.push(release);
    let signalLocked: () => void = () => undefined;
    const lockTaken = new Promise<void>((resolve) => {
      signalLocked = resolve;
    });
    const holding = holder.begin(async (tx) => {
      await tx`LOCK TABLE guard_marker IN ACCESS SHARE MODE`;
      signalLocked();
      await released;
    });
    holding.catch(() => undefined); // afterEach bağlantıyı keserse işlenmemiş red olmasın
    await lockTaken;

    // Act
    const firstLog = recordingLog();
    const first = await settleWithin(resetDatabase(sql, CONFIRMED, firstLog), 7_500);

    // Assert — hızlı ve anlamlı ret, şema yerinde; DROP satırı basılmaz (tx geri alındı — kullanıcı doğrulaması,
    // A5a: eskiden "DROP SCHEMA public CASCADE" hatadan önce basılıyordu, şema ise yerindeydi)
    expect(first.status).toBe('rejected');
    expect(first.status === 'rejected' && isLockTimeoutRejection(first.error)).toBe(true);
    expect(await tableExists(probe, 'guard_marker')).toBe(true);
    expect(await tableExists(probe, 'schema_migrations')).toBe(false);
    expect(firstLog.messages.filter((m) => m.includes('DROP SCHEMA'))).toEqual([]);

    // Act — kilit bırakılınca aynı reset geçer
    release();
    await holding;
    const secondLog = recordingLog();
    await resetDatabase(sql, CONFIRMED, secondLog);

    // Assert — DROP satırı yalnızca başarıdan sonra ve migration satırlarından önce
    expect(await tableExists(probe, 'guard_marker')).toBe(false);
    expect(await tableExists(probe, 'schema_migrations')).toBe(true);
    const dropAt = secondLog.messages.findIndex((m) => m.includes('DROP SCHEMA'));
    const firstMigrationAt = secondLog.messages.findIndex((m) => m.startsWith('↑'));
    expect(dropAt).toBeGreaterThanOrEqual(0);
    expect(dropAt).toBeLessThan(firstMigrationAt);
    expect(secondLog.messages[dropAt]).toContain(name);
  }, 15_000);

  it('rejects when the URL names an allowed database but the connection lands on another one (current_database decides) and leaves it untouched', async () => {
    // Arrange — URL'de izinli ad, `database` seçeneği bağlantıyı desen dışı feda DB'ye yönlendirir
    const scratch = `orbit_scratch_guard_${uniqueSuffix()}`;
    await createScratchDatabase(scratch);
    const sql = connect(withDatabaseName(urls.maintenance, 'orbit_test_reset'), {
      database: scratch,
    });
    const [where] = await sql<{ db: string }[]>`SELECT current_database() AS db`;
    expect(where?.db).toBe(scratch); // pozitif kontrol: kurgu gerçekten başka DB'ye bağlanıyor

    // Act
    const attempt = resetDatabase(sql, CONFIRMED, recordingLog());

    // Assert
    await expect(attempt).rejects.toThrow(Error);
    expect(await tableExists(sql, 'guard_marker')).toBe(true);
    expect(await tableExists(sql, 'schema_migrations')).toBe(false);
  });

  it('rejects production (even confirmed, on an allowed database) before any DDL', async () => {
    // Arrange
    const name = `orbit_test_reset${uniqueSuffix()}`;
    await createScratchDatabase(name);
    const sql = connect(withDatabaseName(urls.maintenance, name));

    // Act
    const attempt = resetDatabase(
      sql,
      { NODE_ENV: 'production', ORBIT_CONFIRM_RESET: 'yes' },
      recordingLog(),
    );

    // Assert
    await expect(attempt).rejects.toThrow(Error);
    expect(await tableExists(sql, 'guard_marker')).toBe(true);
    expect(await tableExists(sql, 'schema_migrations')).toBe(false);
  });

  it('rejects an unconfirmed reset (ORBIT_CONFIRM_RESET missing) on an allowed database before any DDL', async () => {
    // Arrange
    const name = `orbit_test_reset${uniqueSuffix()}`;
    await createScratchDatabase(name);
    const sql = connect(withDatabaseName(urls.maintenance, name));

    // Act
    const attempt = resetDatabase(sql, { NODE_ENV: 'development' }, recordingLog());

    // Assert
    await expect(attempt).rejects.toThrow(Error);
    expect(await tableExists(sql, 'guard_marker')).toBe(true);
    expect(await tableExists(sql, 'schema_migrations')).toBe(false);
  });
});
