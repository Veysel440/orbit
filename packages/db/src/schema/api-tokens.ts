import { sql } from 'drizzle-orm';
import {
  check,
  foreignKey,
  index,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

import { tenantMembers } from './tenant-members.js';

/**
 * API token'ları (migrations/0002_identity.sql, ADR-0005): `orbt_<tenantId>_<secret>`; DB'de sha256 hash;
 * scopes read|write|admin (authz daraltması). Standart RLS.
 */
export const apiTokens = pgTable(
  'api_tokens',
  {
    id: uuid('id').primaryKey(),
    tenantId: uuid('tenant_id').notNull(),
    userId: uuid('user_id').notNull(),
    name: text('name').notNull(),
    secretHash: text('secret_hash').notNull(),
    tokenPrefix: text('token_prefix').notNull(),
    scopes: text('scopes').array().notNull().$type<Array<'read' | 'write' | 'admin'>>(),
    createdBy: uuid('created_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
  },
  (t) => [
    foreignKey({
      columns: [t.tenantId, t.userId],
      foreignColumns: [tenantMembers.tenantId, tenantMembers.userId],
      name: 'api_tokens_tenant_id_user_id_fkey',
    }).onDelete('cascade'),
    uniqueIndex('api_tokens_secret').on(t.tenantId, t.secretHash),
    index('api_tokens_by_user')
      .on(t.tenantId, t.userId)
      .where(sql`revoked_at IS NULL`),
    check(
      'api_tokens_scopes_check',
      sql`cardinality(${t.scopes}) >= 1 AND ${t.scopes} <@ ARRAY['read', 'write', 'admin']::text[]`,
    ),
  ],
);

export type ApiTokenRow = typeof apiTokens.$inferSelect;
export type ApiTokenInsert = typeof apiTokens.$inferInsert;
