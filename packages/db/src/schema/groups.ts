import { sql } from 'drizzle-orm';
import {
  foreignKey,
  index,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

import { tenantMembers } from './tenant-members.js';
import { tenants } from './tenants.js';

/** Gruplar (migrations/0002_identity.sql; standart RLS). Bileşik FK hedefi: UNIQUE (tenant_id, id). */
export const groups = pgTable(
  'groups',
  {
    id: uuid('id').primaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id),
    name: text('name').notNull(),
    description: text('description'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('groups_tenant_id_id_key').on(t.tenantId, t.id),
    uniqueIndex('groups_name').on(t.tenantId, sql`lower(${t.name})`),
  ],
);

export type GroupRow = typeof groups.$inferSelect;
export type GroupInsert = typeof groups.$inferInsert;

/** Grup FK'sının adı — identity repository 23503'ü bu adla 404'e eşler (silinmiş grup; A7b). */
export const GROUP_MEMBERS_GROUP_FK = 'group_members_tenant_id_group_id_fkey';

export const groupMembers = pgTable(
  'group_members',
  {
    tenantId: uuid('tenant_id').notNull(),
    groupId: uuid('group_id').notNull(),
    userId: uuid('user_id').notNull(),
    addedBy: uuid('added_by'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.groupId, t.userId] }),
    foreignKey({
      columns: [t.tenantId, t.groupId],
      foreignColumns: [groups.tenantId, groups.id],
      name: GROUP_MEMBERS_GROUP_FK,
    }).onDelete('cascade'),
    foreignKey({
      columns: [t.tenantId, t.userId],
      foreignColumns: [tenantMembers.tenantId, tenantMembers.userId],
      name: 'group_members_tenant_id_user_id_fkey',
    }).onDelete('cascade'),
    index('group_members_by_user').on(t.tenantId, t.userId, t.groupId),
  ],
);

export type GroupMemberRow = typeof groupMembers.$inferSelect;
