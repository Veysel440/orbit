import { createAuthzConsumers, type AuthzCacheStore } from '@orbit/authz';
import {
  FixedClock,
  silentLogger,
  uuidv7,
  type Clock,
  type ConsumerDefinition,
  type DomainEventInput,
  type EventEnvelope,
  type Logger,
} from '@orbit/core';
import { createDb, publishToOutbox, type DbConnection, type TenantTx } from '@orbit/db';
import { PROBE_TABLE, resolveTestDbUrls, resolveTestRedisUrl, rlsProbe } from '@orbit/db/testing';
import { createIdentityReadPort } from '@orbit/identity';
import { Redis } from 'ioredis';

import { EventStream } from '../../src/events/streams.js';
import { WORKER_TEST_DB } from './global-setup.js';

/** postgres.js bağlantı tipi — worker `postgres` paketine doğrudan bağımlı değil. */
type Sql = DbConnection['sql'];

/** Handler'ların "iş yazımı" için kullandığı probe tablosu (RLS'li; globalSetup kurar). */
export const probe = rlsProbe;

export interface Harness {
  db: DbConnection;
  /** Migrator (BYPASSRLS) — gerçek durum doğrulaması ve temizlik. */
  truth: Sql;
  redis: Redis;
  stream: EventStream;
  clock: FixedClock;
  log: Logger;
  /** Tenant tx içinde publishToOutbox; zarfı döner. */
  publish(
    tenantId: string,
    input: Partial<DomainEventInput> & { occurredAt?: Date },
  ): Promise<EventEnvelope>;
  /** outbox_events + processed_events + rls_probe temizliği (testler arası izolasyon). */
  reset(): Promise<void>;
  close(): Promise<void>;
}

export function createHarness(): Harness {
  const urls = resolveTestDbUrls(WORKER_TEST_DB);
  const runId = uuidv7();
  const db = createDb({ url: urls.app, max: 8, applicationName: 'orbit-worker-int' });
  const truthDb = createDb({
    url: urls.migrator,
    max: 2,
    applicationName: 'orbit-worker-int-truth',
  });
  const redis = new Redis(resolveTestRedisUrl(), { maxRetriesPerRequest: null });
  const stream = new EventStream(redis, {
    key: `orbit-test:${runId}:events`,
    dlqKey: `orbit-test:${runId}:dlq`,
    maxLen: 10_000,
  });
  const clock = new FixedClock('2026-09-13T12:00:00.000Z');

  return {
    db,
    truth: truthDb.sql,
    redis,
    stream,
    clock,
    log: silentLogger,
    publish: (tenantId, input) =>
      db.tenant(tenantId, (tx) =>
        publishToOutbox(
          tx,
          {
            aggregateType: 'issue',
            aggregateId: uuidv7(),
            eventType: 'issue.updated',
            payload: { n: 1 },
            ...input,
          },
          { clock },
        ),
      ),
    reset: async () => {
      await truthDb.sql.unsafe(`TRUNCATE outbox_events, processed_events, ${PROBE_TABLE}`);
      await redis.del(stream.key, stream.dlqKey);
    },
    close: async () => {
      await redis.del(stream.key, stream.dlqKey).catch(() => undefined);
      await redis.quit().catch(() => undefined);
      await db.close();
      await truthDb.close();
    },
  };
}

/**
 * authz consumer'ları — `apps/worker/src/main.ts` ile AYNI kompozisyon (A7b sözleşmesi): üretim adaptörleri (Drizzle repo
 * + outbox publisher) ve `identity: createIdentityReadPort()` (BG-67: `group_deleted` temizliği grubun gerçekten
 * silindiğini identity'ye sorar; BG-68: `member_removed`/`member_invited` uzlaştırması üyeliği okur).
 */
export function workerAuthzConsumers(options: {
  cache: AuthzCacheStore;
  clock: Clock;
  log: Logger;
  keyPrefix?: string;
}): ConsumerDefinition<TenantTx>[] {
  return createAuthzConsumers({ ...options, identity: createIdentityReadPort() });
}

export async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  { timeoutMs = 5000, intervalMs = 20 } = {},
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`waitFor: condition not met within ${timeoutMs}ms`);
}

export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** processed_events satır sayısı (tenant bağımsız, migrator ile). */
export async function processedCount(
  truth: Sql,
  consumer: string,
  eventId?: string,
): Promise<number> {
  const rows = eventId
    ? await truth<
        { n: number }[]
      >`SELECT count(*)::int AS n FROM processed_events WHERE consumer = ${consumer} AND event_id = ${eventId}`
    : await truth<
        { n: number }[]
      >`SELECT count(*)::int AS n FROM processed_events WHERE consumer = ${consumer}`;
  return rows[0]?.n ?? 0;
}

export async function probeNotes(truth: Sql, tenantId: string): Promise<string[]> {
  const rows = await truth<{ note: string }[]>`
    SELECT note FROM ${truth(PROBE_TABLE)} WHERE tenant_id = ${tenantId} ORDER BY created_at, note`;
  return rows.map((r) => r.note);
}

export async function unpublishedIds(truth: Sql): Promise<string[]> {
  const rows = await truth<{ id: string }[]>`
    SELECT id FROM outbox_events WHERE published_at IS NULL ORDER BY occurred_at, id`;
  return rows.map((r) => r.id);
}
