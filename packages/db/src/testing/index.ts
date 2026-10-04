/**
 * @orbit/db/testing — test yardımcıları. YALNIZCA test dosyalarından ve modüllerin `src/testing/` fake'lerinden
 * (`tenantTxStub`, `withCanonicalUuidArgs`, `createInMemoryOutbox`) import edilir; üretim `src/**` import etmez
 * (apps/<x>/src taraması migrator DSN'inin uygulama
 * koduna sızmasını zaten engeller).
 * Migrator DSN'inin test tarafındaki tek kullanım noktası burasıdır (ADR-0002 uygulama notları).
 */
import {
  asDbInstant,
  isUuid,
  loadDotEnv,
  uuidv7,
  type Clock,
  type DbInstant,
  type DomainEventInput,
  type EventEnvelope,
  type OutboxPort,
} from '@orbit/core';
import { pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import postgres from 'postgres';

import { migrateUp } from '../migrations/runner.js';
import { assertOutboxInput } from '../outbox.js';
import { MIGRATIONS_DIR } from '../paths.js';
import { renderRlsTemplate } from '../rls.js';
import { createTenantTxStub, type TenantTx } from '../tenant.js';

// sözleşme takımı (vitest'e bağlı) ayrı alt yolda: `@orbit/db/testing/contract`

/**
 * In-memory fake'ler için `TenantTx` tutamağı (içinde Drizzle tx yok): fake repository `tx.tenantId`'yi okur;
 * gerçek repository'ye verilirse `drizzleTx()` `TypeError` fırlatır.
 */
/** Sahteler için `dbInstant` biçimi (µs kanonik UTC; JS saati ms → kesir `000` ile tamamlanır). */
export function dbInstantOf(date: Date): DbInstant {
  return asDbInstant(date.toISOString().replace(/Z$/, '000Z'));
}

export function tenantTxStub(tenantId: string): TenantTx {
  return createTenantTxStub(tenantId);
}

/**
 * Fake repository'yi Postgres `uuid` semantiğine hizalar (BG-37, BL-196): PG `uuid` karşılaştırması harf duyarsız ve
 * çıktısı küçük harf, `text`/`jsonb` ise harfi korur; fake'ler `Map`/`===` ile harf duyarlı. Sarmalayıcı YALNIZCA id
 * taşıyan değerleri küçük harfe çevirir:
 *  - düz nesne alanlarında anahtarı `id`/`ids`, `…Id`/`…Ids` ya da `…By` (kullanıcı id'si: `createdBy`, `assignedBy`) olan
 *    uuid biçimli metin (dizi içindekiler dahil); diğer anahtarların metni (`name`, `subject`, koşul `in` değerleri)
 *    olduğu gibi kalır, dizi/nesne alt ağaçlarına aynı kuralla inilir;
 *  - konumsal metin argümanı (ör. `findById(ctx, id)`) uuid biçimliyse — `verbatimArgs`'ta adı geçen metotlar hariç
 *    (`users.findLink(exec, issuer, subject)`: `text` sütunu).
 * Değişmeyen nesne aynı referansla geçer (ctx / TenantTx kimliği korunur); sembol anahtarlı nesneler (TenantTx tutamağı),
 * `Date` ve düz olmayan değerler olduğu gibi. Düz olmayan repository (class örneği) sessizce eksik sarılmasın → `TypeError`.
 */
export function withCanonicalUuidArgs<T extends object>(
  repository: T,
  options: { verbatimArgs?: readonly string[] } = {},
): T {
  const verbatim = new Set(options.verbatimArgs ?? []);
  const seen = new Set<string>();
  const wrapped = wrapNamespace(repository, '', verbatim, seen) as T;
  // yanlış yazılmış / yeniden adlandırılmış metot muafiyeti sessizce kaldırmasın
  const unknown = [...verbatim].filter((name) => !seen.has(name));
  if (unknown.length > 0) {
    throw new TypeError(
      `withCanonicalUuidArgs: verbatimArgs bilinmeyen metot: ${unknown.join(', ')}`,
    );
  }
  return wrapped;
}

/** Id taşıyan nesne anahtarları (Drizzle `uuid` sütun adları; `canonical-uuid-args.test.ts` bunu şemaya kilitler). */
export const CANONICAL_ID_KEY_RE = /^(id|ids)$|(Id|Ids|By)$/;

function wrapNamespace(
  target: object,
  path: string,
  verbatim: ReadonlySet<string>,
  seen: Set<string>,
): object {
  if (!isPlainObject(target)) {
    throw new TypeError(`withCanonicalUuidArgs: düz nesne bekleniyordu (${path || 'kök'})`);
  }
  const wrapped: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(target)) {
    const name = path ? `${path}.${key}` : key;
    if (typeof value === 'function') {
      seen.add(name);
      const method = value as (...args: unknown[]) => unknown;
      wrapped[key] = verbatim.has(name)
        ? (...args: unknown[]) => method.apply(target, args)
        : (...args: unknown[]) => method.apply(target, args.map(canonicalArg));
    } else if (typeof value === 'object' && value !== null) {
      wrapped[key] = wrapNamespace(value, name, verbatim, seen);
    } else {
      wrapped[key] = value;
    }
  }
  return wrapped;
}

/** Konumsal argüman: metin → uuid ise küçük harf; dizi → öğe öğe; nesne → anahtar kuralı. */
function canonicalArg(value: unknown): unknown {
  if (typeof value === 'string') return canonicalUuid(value);
  if (Array.isArray(value)) return mapArray(value, canonicalArg);
  return canonicalObject(value);
}

/** Id anahtarı altındaki değer: metin ya da metin dizisi. */
function canonicalIdValue(value: unknown): unknown {
  if (typeof value === 'string') return canonicalUuid(value);
  if (Array.isArray(value)) return mapArray(value, canonicalIdValue);
  return value;
}

/** Id olmayan anahtar altındaki değer: metin korunur, alt ağaçlara anahtar kuralıyla inilir. */
function canonicalNested(value: unknown): unknown {
  if (Array.isArray(value)) return mapArray(value, canonicalNested);
  return canonicalObject(value);
}

function canonicalObject(value: unknown): unknown {
  if (!isPlainObject(value)) return value;
  let changed = false;
  const next: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value)) {
    const mapped = CANONICAL_ID_KEY_RE.test(key) ? canonicalIdValue(inner) : canonicalNested(inner);
    if (mapped !== inner) changed = true;
    next[key] = mapped;
  }
  return changed ? next : value;
}

function mapArray(values: readonly unknown[], fn: (value: unknown) => unknown): unknown {
  let changed = false;
  const next = values.map((value) => {
    const mapped = fn(value);
    if (mapped !== value) changed = true;
    return mapped;
  });
  return changed ? next : values;
}

function canonicalUuid(value: string): string {
  return isUuid(value) ? value.toLowerCase() : value;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return (
    (proto === Object.prototype || proto === null) &&
    Object.getOwnPropertySymbols(value).length === 0
  );
}

/** `OutboxPort<TenantTx>` fake'i — tüm modüllerin tek kopyası (BL-02); `tenantId` tutamaktan, `eventId` uuidv7. */
export interface InMemoryOutbox {
  port: OutboxPort<TenantTx>;
  events: EventEnvelope[];
  ofType(eventType: string): EventEnvelope[];
  clear(): void;
}

/**
 * Üretim yayıncısıyla aynı sözleşme (BL-184; `test/contract/outbox.contract.ts` ikisine karşı koşar): girdi
 * `assertOutboxInput` ile doğrulanır, `occurredAt` verilmezse enjekte edilen saatten.
 */
export function createInMemoryOutbox(options: { clock: Clock }): InMemoryOutbox {
  const events: EventEnvelope[] = [];
  return {
    events,
    port: {
      async publish<T>(tx: TenantTx, input: DomainEventInput<T>) {
        assertOutboxInput(input);
        const envelope: EventEnvelope<T> = {
          eventId: uuidv7(),
          tenantId: tx.tenantId,
          aggregateType: input.aggregateType,
          aggregateId: input.aggregateId,
          eventType: input.eventType,
          schemaVersion: input.schemaVersion ?? 1,
          payload: input.payload,
          actorId: input.actorId ?? null,
          requestId: input.requestId ?? null,
          occurredAt: (input.occurredAt ?? options.clock.now()).toISOString(),
        };
        events.push(envelope as EventEnvelope);
        return envelope;
      },
    },
    ofType: (eventType) => events.filter((event) => event.eventType === eventType),
    clear: () => {
      events.length = 0;
    },
  };
}

export interface TestDbUrls {
  /** Uygulama rolü (orbit_app) → test DB. Test edilen davranış bu bağlantıyla üretilir. */
  app: string;
  /** Migrator rolü (orbit_migrator, BYPASSRLS) → test DB. Kurulum ve "gerçek durum" doğrulaması için. */
  migrator: string;
  /** Migrator rolü → bakım DB'si (DATABASE_URL_MIGRATOR'daki DB). CREATE/DROP DATABASE buradan yapılır. */
  maintenance: string;
  dbName: string;
}

const DB_NAME_RE = /^[a-z_][a-z0-9_]*$/;

export function withDatabaseName(url: string, dbName: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${dbName}`;
  return parsed.toString();
}

/**
 * `.env`'deki (repo kökü) DATABASE_URL / DATABASE_URL_MIGRATOR alınır (port dahil), DB adı test DB'sine
 * çevrilir. Ad `_test` içermek zorunda: drop/create edilir, dev DB'si yanlışlıkla düşmesin.
 */
export function resolveTestDbUrls(
  dbName = process.env['TEST_DATABASE_NAME'] ?? 'orbit_test',
): TestDbUrls {
  loadDotEnv();
  const app = process.env['DATABASE_URL'];
  const migrator = process.env['DATABASE_URL_MIGRATOR'];
  if (!app || !migrator) {
    throw new Error(
      'Integration testler için DATABASE_URL ve DATABASE_URL_MIGRATOR gerekli. ' +
        'cp .env.example .env && docker compose -f infra/docker-compose.yml up -d',
    );
  }
  if (!DB_NAME_RE.test(dbName) || !dbName.includes('_test')) {
    throw new Error(
      `Test DB adı "_test" içermeli ve güvenli bir tanımlayıcı olmalı (drop/create edilir): ${dbName}`,
    );
  }
  return {
    app: withDatabaseName(app, dbName),
    migrator: withDatabaseName(migrator, dbName),
    maintenance: migrator,
    dbName,
  };
}

/** `.env`'deki REDIS_URL (docker compose: redis://localhost:6379). */
export function resolveTestRedisUrl(): string {
  loadDotEnv();
  return process.env['REDIS_URL'] ?? 'redis://localhost:6379';
}

/** Testlerde kullanılan probe tablosu — migration DEĞİL; rls.sql şablonuyla kurulur. */
export const PROBE_TABLE = 'rls_probe';

/** Probe tablosunun Drizzle tanımı (handler/test yazımları için). */
export const rlsProbe = pgTable(PROBE_TABLE, {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  note: text('note').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const PROBE_TABLE_DDL = `
  CREATE TABLE ${PROBE_TABLE} (
    id         uuid PRIMARY KEY,
    tenant_id  uuid NOT NULL,
    note       text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE INDEX ${PROBE_TABLE}_tenant ON ${PROBE_TABLE} (tenant_id, created_at);
`;

export interface CreateTestDatabaseOptions {
  /** Gerçek migration'ları uygula (varsayılan true). */
  migrate?: boolean;
  /** rls.sql şablonuyla `rls_probe` tablosunu kur (varsayılan false). */
  probeTable?: boolean;
}

/**
 * Test DB'sini sıfırdan kurar: DROP (FORCE) → CREATE → migration'lar (→ probe tablosu).
 * globalSetup'ta bir kez çağrılır; test dosyaları paralel koşar ve kendi tenant id'leriyle izole olur.
 */
export async function createTestDatabase(
  dbName?: string,
  options: CreateTestDatabaseOptions = {},
): Promise<TestDbUrls> {
  const urls = resolveTestDbUrls(dbName);
  const opts = { max: 1, onnotice: () => undefined } as const;

  const maintenance = postgres(urls.maintenance, opts);
  try {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${urls.dbName}" WITH (FORCE)`);
    await maintenance.unsafe(`CREATE DATABASE "${urls.dbName}"`);
  } finally {
    await maintenance.end({ timeout: 5 });
  }

  if (options.migrate !== false || options.probeTable) {
    const migrator = postgres(urls.migrator, opts);
    try {
      if (options.migrate !== false) await migrateUp(migrator, { dir: MIGRATIONS_DIR });
      if (options.probeTable) {
        await migrator.unsafe(PROBE_TABLE_DDL);
        await migrator.unsafe(renderRlsTemplate(PROBE_TABLE));
      }
    } finally {
      await migrator.end({ timeout: 5 });
    }
  }
  return urls;
}
