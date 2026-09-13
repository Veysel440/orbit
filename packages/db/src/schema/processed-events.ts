import { pgTable, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core';

/**
 * Idempotent consumer defteri (migrations/0001_outbox.sql, ADR-0003). Standart tenant RLS:
 * consumer daima db.tenant(event.tenantId) içinde çalışır; handler ile aynı transaction'da yazılır.
 */
export const processedEvents = pgTable(
  'processed_events',
  {
    tenantId: uuid('tenant_id').notNull(),
    consumer: text('consumer').notNull(),
    eventId: uuid('event_id').notNull(),
    processedAt: timestamp('processed_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.consumer, t.eventId] })],
);

export type ProcessedEventRow = typeof processedEvents.$inferSelect;
