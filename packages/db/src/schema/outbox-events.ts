import { sql } from 'drizzle-orm';
import { index, integer, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

/**
 * Transactional outbox (migrations/0001_outbox.sql, ADR-0003). RLS yok — bkz. migration başlığı ve
 * DEFAULT_RLS_ALLOWLIST (src/rls.ts). Yalnızca src/outbox.ts bu tabloya dokunur.
 */
export const outboxEvents = pgTable(
  'outbox_events',
  {
    id: uuid('id').primaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .default(sql`NULLIF(current_setting('app.tenant_id', true), '')::uuid`),
    aggregateType: text('aggregate_type').notNull(),
    aggregateId: uuid('aggregate_id').notNull(),
    eventType: text('event_type').notNull(),
    schemaVersion: integer('schema_version').notNull().default(1),
    payload: jsonb('payload').notNull().$type<unknown>(),
    actorId: uuid('actor_id'),
    requestId: text('request_id'),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
    publishedAt: timestamp('published_at', { withTimezone: true }),
  },
  (t) => [
    index('outbox_events_unpublished')
      .on(t.occurredAt, t.id)
      .where(sql`published_at IS NULL`),
    index('outbox_events_tenant_occurred').on(t.tenantId, t.occurredAt),
  ],
);

export type OutboxEventRow = typeof outboxEvents.$inferSelect;
export type OutboxEventInsert = typeof outboxEvents.$inferInsert;
