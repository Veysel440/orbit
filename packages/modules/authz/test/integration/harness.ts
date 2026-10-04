import { FixedClock, uuidv7, type EventEnvelope, type Logger } from '@orbit/core';
import { createDb, drizzleTx, type DbConnection, type TenantTx } from '@orbit/db';
import { sql } from 'drizzle-orm';
import { resolveTestDbUrls, resolveTestRedisUrl } from '@orbit/db/testing';
import { Redis } from 'ioredis';
import postgres, { type Sql } from 'postgres';

import {
  createRedisCacheStore,
  type AuthzModule,
  type AuthzOptions,
  type L1Options,
} from '../../src/index.js';
import {
  buildTestAuthzConsumers,
  buildWorld,
  createFakeIdentityPort,
  createFakeIdentityState,
  createFakeProjectsPort,
  createFakeProjectsState,
  createTestAuthz,
  seedWorldPorts,
  seedWorldWithCommands,
  type AuthzRepository,
  type FakeIdentityState,
  type FakeProjectsState,
  type World,
} from '../../src/testing/index.js';
import { AUTHZ_TEST_DB } from './global-setup.js';

/**
 * Integration harness: gerçek Postgres (orbit_app rolü, RLS) + migrator "truth" bağlantısı + gerçek Redis
 * (anahtar ön eki `orbit-test:<uuidv7>:authz`, close'da silinir). identity/projects port'ları FAKE
 * (authz hiçbir modüle bağımlı değil — K2); tenants satırları FK için truth ile yazılır.
 */
export interface CapturingLogger extends Logger {
  warnings: Array<{ obj: object; msg?: string }>;
}

export function capturingLogger(): CapturingLogger {
  const warnings: CapturingLogger['warnings'] = [];
  return {
    warnings,
    debug: () => undefined,
    info: () => undefined,
    warn: (obj, msg) => {
      warnings.push({ obj, msg });
    },
    error: () => undefined,
  };
}

export interface Harness {
  db: DbConnection;
  truth: Sql;
  redis: Redis;
  keyPrefix: string;
  clock: FixedClock;
  log: CapturingLogger;
  identity: FakeIdentityState;
  projects: FakeProjectsState;
  authz: AuthzModule;
  /** Modülün Drizzle repository'si — `deps` yerine açık alan (BL-45). */
  repo: AuthzRepository;
  /**
   * Aynı cache/port/repo/clock/log'u paylaşan YENİ authz örneği; L1/L2 ayarı kurulum seçeneğidir
   * (çalışma anında mutasyon yok). Yeni örneğin L1'i boş başlar; L2 (Redis, aynı keyPrefix) ortaktır.
   */
  withSettings(settings: { l1?: Partial<L1Options>; options?: Partial<AuthzOptions> }): AuthzModule;
  /** Aynı port/cache/outbox'la, verilen (dekore edilmiş) repository'yle authz örneği (kapılı yarış testleri). */
  withRepo(repo: AuthzRepository, settings?: { clock?: FixedClock }): AuthzModule;
  consumers: ReturnType<typeof buildTestAuthzConsumers>;
  /**
   * Yarış testleri için AYRI havuz (orbit_app, RLS): karşı oturum `db`'nin havuzundan bağlantı beklemez; ilk çağrıda
   * kurulur, `close`'da kapanır (A7b kapılı testler).
   */
  peer(): DbConnection;
  /** Yeni tenant satırı (global tablo; FK için). */
  createTenantRow(id?: string): Promise<string>;
  /**
   * Temizlik (teardown): tenant'ın authz satırları + tenants satırı, migrator ile (FK sırasıyla). outbox yazan
   * testler için değil (outbox_events satırı tenants'a FK değil; yalnızca authz tabloları).
   */
  deleteTenant(tenantId: string): Promise<void>;
  /** Dünyayı kurar: tenant satırı + port'lar + komutlarla authz verisi. */
  seedWorld(): Promise<World>;
  outboxEvents(tenantId: string): Promise<EventEnvelope[]>;
  /** Redis: bu harness'ın anahtarları. */
  keys(): Promise<string[]>;
  close(): Promise<void>;
}

export interface HarnessOptions {
  l1TtlMs?: number;
  /** Fail-fast istemci ayarları (API ile aynı); varsayılan açık. */
  redisUrl?: string;
}

export async function createHarness(options: HarnessOptions = {}): Promise<Harness> {
  const urls = resolveTestDbUrls(AUTHZ_TEST_DB);
  const db = createDb({ url: urls.app, max: 8, applicationName: 'orbit-authz-int' });
  const truth = postgres(urls.migrator, { max: 2, onnotice: () => undefined });
  const redis = new Redis(options.redisUrl ?? resolveTestRedisUrl(), {
    enableOfflineQueue: false,
    commandTimeout: 500,
    maxRetriesPerRequest: 1,
    lazyConnect: true,
  });
  redis.on('error', () => undefined);
  await redis.connect().catch(() => undefined);
  const keyPrefix = `orbit-test:${uuidv7()}:authz`;
  const clock = new FixedClock('2026-09-15T12:00:00.000Z');
  const log = capturingLogger();
  const identity = createFakeIdentityState();
  const projects = createFakeProjectsState();
  const cache = createRedisCacheStore(redis);

  const base = {
    clock,
    log,
    cache,
    identity: createFakeIdentityPort(identity),
    projects: createFakeProjectsPort(projects),
  };
  const baseL1: L1Options = { ttlMs: options.l1TtlMs ?? 500, maxEntries: 20_000 };
  const baseOptions: Partial<AuthzOptions> = { keyPrefix, cacheWarnIntervalMs: 0 };
  const { authz, repo, outbox } = createTestAuthz({ ...base, l1: baseL1, options: baseOptions });
  const withSettings: Harness['withSettings'] = (settings) =>
    createTestAuthz({
      ...base,
      repo,
      outbox,
      l1: { ...baseL1, ...settings.l1 },
      options: { ...baseOptions, ...settings.options },
    }).authz;
  const withRepo: Harness['withRepo'] = (decorated, settings = {}) =>
    createTestAuthz({
      ...base,
      clock: settings.clock ?? clock,
      repo: decorated,
      outbox,
      l1: baseL1,
      options: baseOptions,
    }).authz;
  // A7b: cleanup komutu güncel durumu identity port'undan okur (BG-67/68) — worker kompozisyonuyla aynı şekil
  const consumers = buildTestAuthzConsumers({
    cache,
    clock,
    log,
    keyPrefix,
    repo,
    outbox,
    identity: base.identity,
  } as Parameters<typeof buildTestAuthzConsumers>[0]);
  let peerDb: DbConnection | null = null;
  const peer = (): DbConnection => {
    peerDb ??= createDb({ url: urls.app, max: 4, applicationName: 'orbit-authz-int-peer' });
    return peerDb;
  };

  const createTenantRow = async (id = uuidv7()): Promise<string> => {
    await truth`INSERT INTO tenants (id, slug, name) VALUES (${id}, ${`t${id.slice(-12)}`}, ${'T'})`;
    return id;
  };

  const scanKeys = async (): Promise<string[]> => {
    const found: string[] = [];
    let cursor = '0';
    do {
      const [next, batch] = await redis.scan(cursor, 'MATCH', `${keyPrefix}:*`, 'COUNT', 500);
      cursor = next;
      found.push(...batch);
    } while (cursor !== '0');
    return found;
  };

  return {
    db,
    truth,
    redis,
    keyPrefix,
    clock,
    log,
    identity,
    projects,
    authz,
    repo,
    withSettings,
    withRepo,
    consumers,
    peer,
    createTenantRow,
    async deleteTenant(tenantId) {
      await truth.begin(async (sql) => {
        await sql`DELETE FROM project_permission_schemes WHERE tenant_id = ${tenantId}`;
        await sql`DELETE FROM permission_grants WHERE tenant_id = ${tenantId}`;
        await sql`DELETE FROM project_role_actors WHERE tenant_id = ${tenantId}`;
        await sql`DELETE FROM permission_schemes WHERE tenant_id = ${tenantId}`;
        await sql`DELETE FROM project_roles WHERE tenant_id = ${tenantId}`;
        await sql`DELETE FROM tenants WHERE id = ${tenantId}`;
      });
    },
    async seedWorld() {
      const world = buildWorld();
      await createTenantRow(world.tenantId);
      seedWorldPorts(world, identity, projects);
      await seedWorldWithCommands(world, { authz, repo }, db);
      authz.loader.clearL1();
      return world;
    },
    async outboxEvents(tenantId) {
      const rows = await truth<
        Array<{
          id: string;
          tenant_id: string;
          aggregate_type: string;
          aggregate_id: string;
          event_type: string;
          schema_version: number;
          payload: unknown;
          actor_id: string | null;
          request_id: string | null;
          occurred_at: Date;
        }>
      >`SELECT id, tenant_id, aggregate_type, aggregate_id, event_type, schema_version, payload, actor_id, request_id, occurred_at
         FROM outbox_events WHERE tenant_id = ${tenantId} ORDER BY occurred_at, id`;
      return rows.map((row) => ({
        eventId: row.id,
        tenantId: row.tenant_id,
        aggregateType: row.aggregate_type,
        aggregateId: row.aggregate_id,
        eventType: row.event_type,
        schemaVersion: row.schema_version,
        payload: row.payload,
        actorId: row.actor_id,
        requestId: row.request_id,
        occurredAt: row.occurred_at.toISOString(),
      }));
    },
    keys: scanKeys,
    async close() {
      try {
        const found = await scanKeys();
        if (found.length > 0) await redis.del(...found);
      } catch {
        // Redis kapalı senaryosu
      }
      redis.disconnect();
      if (peerDb) await peerDb.close();
      await db.close();
      await truth.end({ timeout: 5 });
    },
  };
}

export function pgCode(error: unknown): string | null {
  for (let e: unknown = error; e instanceof Error; e = e.cause) {
    const code = (e as { code?: unknown }).code;
    // yalnızca SQLSTATE (5 karakter); AppError.code ('VALIDATION', 'CONFLICT') atlanır
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return code;
  }
  return null;
}

// ---------- A7b kapılı yarış yardımcıları (sleep yok: koşul yoklaması) ----------

export interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
}

export function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** Tutamağın backend pid'i (kapıda bekleyen oturumu `pg_blocking_pids` ile tanımak için). */
export async function backendPid(tx: TenantTx): Promise<number> {
  const rows = (await drizzleTx(tx).execute(
    sql`select pg_backend_pid() as pid`,
  )) as unknown as Array<{
    pid: number;
  }>;
  return Number(rows[0]?.pid);
}

/** Kapı neden açıldı: karşı oturum `holderPid`'i bekliyor (`blocked`), karşı promise sonuçlandı (`settled`), süre doldu. */
export type GateOpenedBy = 'blocked' | 'settled' | 'deadline';

/**
 * İlerleme koşulu (zaman değil): `holderPid`'i bekleyen bir oturum `pg_stat_activity`'de görünene YA DA `other`
 * sonuçlanana kadar yoklar (hangisi önce). `deadlineMs` yalnızca asılı kalmayı önler; `deadline` sonucu testte
 * "araya girme kanıtsız" diye kırmızıya çevrilir. `pg_blocking_pids` başka rolün oturumu için de çalışır.
 */
export async function untilBlockedOrSettled(
  truth: Sql,
  holderPid: number,
  other: Promise<unknown>,
  deadlineMs = 10_000,
): Promise<GateOpenedBy> {
  let settled = false;
  other.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  const deadline = performance.now() + deadlineMs;
  while (performance.now() < deadline) {
    if (settled) return 'settled';
    const [row] = await truth<Array<{ n: number }>>`
      SELECT count(*)::int AS n FROM pg_stat_activity WHERE ${holderPid}::int = ANY(pg_blocking_pids(pid))`;
    if ((row?.n ?? 0) > 0) return 'blocked';
    await new Promise((resolve) => setImmediate(resolve));
  }
  return settled ? 'settled' : 'deadline';
}

export function percentile(samplesMs: number[], p: number): number {
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index] ?? 0;
}
