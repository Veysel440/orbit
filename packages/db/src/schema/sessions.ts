import { sql } from 'drizzle-orm';
import {
  check,
  foreignKey,
  index,
  inet,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

import { tenantMembers } from './tenant-members.js';

/**
 * Tenant-scoped opak oturumlar (migrations/0002_identity.sql, ADR-0005). Çerez `orbit_sid=<tenantId>.<secret>`;
 * DB'de yalnızca sha256 hash; arama db.tenant(tenantId) içinde → standart RLS.
 */
export const sessions = pgTable(
  'sessions',
  {
    id: uuid('id').primaryKey(),
    tenantId: uuid('tenant_id').notNull(),
    userId: uuid('user_id').notNull(),
    secretHash: text('secret_hash').notNull(),
    method: text('method').notNull().$type<'oidc' | 'dev'>(),
    ip: inet('ip'),
    userAgent: text('user_agent'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    revokeReason: text('revoke_reason'),
  },
  (t) => [
    foreignKey({
      columns: [t.tenantId, t.userId],
      foreignColumns: [tenantMembers.tenantId, tenantMembers.userId],
      name: 'sessions_tenant_id_user_id_fkey',
    }).onDelete('cascade'),
    uniqueIndex('sessions_secret').on(t.tenantId, t.secretHash),
    index('sessions_by_user')
      .on(t.tenantId, t.userId, t.expiresAt)
      .where(sql`revoked_at IS NULL`),
    index('sessions_by_expiry').on(t.tenantId, t.expiresAt),
    // purge'ün iptal dalı (migrations/0006, BL-49); partial: iptal oranı ~%1 → 32 kB @200k satır
    index('sessions_by_revoked')
      .on(t.tenantId, t.revokedAt)
      .where(sql`revoked_at IS NOT NULL`),
    check('sessions_method_check', sql`${t.method} IN ('oidc', 'dev')`),
  ],
);

export type SessionRow = typeof sessions.$inferSelect;
export type SessionInsert = typeof sessions.$inferInsert;
