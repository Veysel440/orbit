import {
  assertDomainEventInput,
  isUuid,
  uuidv7,
  type Clock,
  type DomainEventInput,
  type EventEnvelope,
  type OutboxPort,
} from '@orbit/core';
import { asc, inArray, isNull, sql } from 'drizzle-orm';

import type { DbExecutor } from './client.js';
import { outboxEvents, processedEvents, type OutboxEventRow } from './schema/index.js';
import { drizzleTx, tenantOfHandle, type TenantTx } from './tenant.js';

/**
 * Transactional outbox yazma/okuma API'si (ADR-0003). `outbox_events` tablosuna yalnızca bu dosya dokunur.
 *
 *  - Yazma: `publishToOutbox(tx, input)` — iş verisiyle AYNI tenant transaction'ında INSERT.
 *  - Relay:  `claimUnpublished()` (FOR UPDATE SKIP LOCKED, occurred_at/id sırası) → yayın → `markPublished()`.
 *  - Consumer: `markProcessed()` — handler ile aynı tenant tx'inde; `false` = daha önce işlenmiş (idempotent atla).
 */

export interface PublishDeps {
  clock: Clock;
}

/** Modüllerin `OutboxPort`'unun tek üretim uygulaması; modül `src/index.ts` fabrikası bağlar. */
export function createOutboxPublisher(deps: PublishDeps): OutboxPort<TenantTx> {
  return { publish: (tx, input) => publishToOutbox(tx, input, deps) };
}

/**
 * Yayın girdisi sözleşmesi — üretim yayıncısı ve in-memory fake (`@orbit/db/testing`) AYNI kontrolü yapar (BL-184):
 * event/aggregate tipi, schemaVersion, payload (`null` geçerli) + `aggregateId` UUID (değilse `TypeError`).
 */
export function assertOutboxInput<TPayload>(input: DomainEventInput<TPayload>): void {
  assertDomainEventInput(input);
  if (!isUuid(input.aggregateId)) {
    throw new TypeError(
      `publishToOutbox: aggregateId must be a UUID, got ${JSON.stringify(input.aggregateId)}`,
    );
  }
}

export async function publishToOutbox<TPayload>(
  tx: TenantTx,
  input: DomainEventInput<TPayload>,
  deps: PublishDeps,
): Promise<EventEnvelope<TPayload>> {
  assertOutboxInput(input);

  const eventId = uuidv7();
  const schemaVersion = input.schemaVersion ?? 1;
  const occurredAt = input.occurredAt ?? deps.clock.now();

  // tenant_id bilinçli olarak VERİLMEZ: DB DEFAULT'u app.tenant_id GUC'undan alır, trigger doğrular.
  const [row] = await drizzleTx(tx)
    .insert(outboxEvents)
    .values({
      id: eventId,
      aggregateType: input.aggregateType,
      aggregateId: input.aggregateId,
      eventType: input.eventType,
      schemaVersion,
      // `payload: null` sözleşmede geçerli (assertDomainEventInput); sürücü JS null'u SQL NULL bağlar → NOT NULL
      // ihlali (23502, A2 sözleşme testi). JSON `null` olarak yazılır; okurken yine JS null döner.
      payload: input.payload === null ? sql`'null'::jsonb` : input.payload,
      actorId: input.actorId ?? null,
      requestId: input.requestId ?? null,
      occurredAt,
    })
    .returning({ tenantId: outboxEvents.tenantId, occurredAt: outboxEvents.occurredAt });
  if (!row) throw new Error('publishToOutbox: insert returned no row');

  return {
    eventId,
    tenantId: row.tenantId,
    aggregateType: input.aggregateType,
    aggregateId: input.aggregateId,
    eventType: input.eventType,
    schemaVersion,
    payload: input.payload,
    actorId: input.actorId ?? null,
    requestId: input.requestId ?? null,
    occurredAt: row.occurredAt.toISOString(),
  };
}

export function toEnvelope(row: OutboxEventRow): EventEnvelope {
  return {
    eventId: row.id,
    tenantId: row.tenantId,
    aggregateType: row.aggregateType,
    aggregateId: row.aggregateId,
    eventType: row.eventType,
    schemaVersion: row.schemaVersion,
    payload: row.payload,
    actorId: row.actorId,
    requestId: row.requestId,
    occurredAt: row.occurredAt.toISOString(),
  };
}

/**
 * Yayınlanmamış satırları (occurred_at, id) sırasıyla kilitleyerek alır. `SKIP LOCKED`: eşzamanlı
 * ikinci relay aynı satırları atlar → hiçbir event iki kez claim edilmez. Transaction içinde çağrılmalı.
 */
export async function claimUnpublished(tx: DbExecutor, limit: number): Promise<OutboxEventRow[]> {
  return tx
    .select()
    .from(outboxEvents)
    .where(isNull(outboxEvents.publishedAt))
    .orderBy(asc(outboxEvents.occurredAt), asc(outboxEvents.id))
    .limit(limit)
    .for('update', { skipLocked: true });
}

/** Yayınlanan satırları işaretler; etkilenen satır sayısını döner. */
export async function markPublished(
  tx: DbExecutor,
  eventIds: readonly string[],
  publishedAt: Date,
): Promise<number> {
  if (eventIds.length === 0) return 0;
  const rows = await tx
    .update(outboxEvents)
    .set({ publishedAt })
    .where(inArray(outboxEvents.id, [...eventIds]))
    .returning({ id: outboxEvents.id });
  return rows.length;
}

export interface OutboxStats {
  unpublished: number;
  /** En eski yayınlanmamış event'in yaşı (ms); kuyruk boşsa 0. Alarm eşiği: > 5s (docs/plan.md 8.3). */
  lagMs: number;
}

export async function outboxStats(tx: DbExecutor, now: Date): Promise<OutboxStats> {
  const [row] = await tx
    .select({
      unpublished: sql<number>`count(*)::int`,
      oldest: sql<Date | null>`min(${outboxEvents.occurredAt})`,
    })
    .from(outboxEvents)
    .where(isNull(outboxEvents.publishedAt));
  const oldest = row?.oldest ? new Date(row.oldest) : null;
  return {
    unpublished: row?.unpublished ?? 0,
    lagMs: oldest ? Math.max(0, now.getTime() - oldest.getTime()) : 0,
  };
}

export interface ProcessedEventKey {
  tenantId: string;
  consumer: string;
  eventId: string;
}

/**
 * Idempotency defteri: satır yeni eklendiyse `true`, daha önce işlenmişse `false`.
 * Handler ile AYNI transaction'da çağrılır; handler hata verirse rollback ile satır da silinir → retry mümkün.
 */
export async function markProcessed(tx: TenantTx, key: ProcessedEventKey): Promise<boolean> {
  // tek doğruluk kaynağı tutamak (A1 review): anahtar başka tenant'ı söylüyorsa RLS'e bırakmadan reddet
  const tenantId = tenantOfHandle(tx, key.tenantId, 'markProcessed: key.tenantId');
  const rows = await drizzleTx(tx)
    .insert(processedEvents)
    .values({ tenantId, consumer: key.consumer, eventId: key.eventId })
    .onConflictDoNothing()
    .returning({ eventId: processedEvents.eventId });
  return rows.length === 1;
}
