import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';

import { tenants } from './tenants.js';
import { users } from './users.js';

/**
 * Tenant üyeliği (migrations/0002_identity.sql; standart RLS). Durum makinesi ve "son aktif admin"
 * kuralı @orbit/identity domain'inde; sayım `tenant_members_active_admins` partial index'iyle.
 */
export const tenantMembers = pgTable(
  'tenant_members',
  {
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    status: text('status').notNull().$type<'invited' | 'active' | 'suspended'>(),
    isTenantAdmin: boolean('is_tenant_admin').notNull().default(false),
    invitedBy: uuid('invited_by'),
    invitedAt: timestamp('invited_at', { withTimezone: true }),
    joinedAt: timestamp('joined_at', { withTimezone: true }),
    suspendedAt: timestamp('suspended_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.userId] }),
    index('tenant_members_by_status').on(t.tenantId, t.status, t.userId),
    index('tenant_members_active_admins')
      .on(t.tenantId)
      .where(sql`is_tenant_admin AND status = 'active'`),
    check('tenant_members_status_check', sql`${t.status} IN ('invited', 'active', 'suspended')`),
  ],
);

export type TenantMemberRow = typeof tenantMembers.$inferSelect;
export type TenantMemberInsert = typeof tenantMembers.$inferInsert;
