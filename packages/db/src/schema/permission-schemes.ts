import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  customType,
  foreignKey,
  index,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

import { tenants } from './tenants.js';

/**
 * Permission scheme (migrations/0003_authz.sql; standart RLS, ADR-0004). Tenant başına TAM bir varsayılan:
 * partial unique "en fazla 1" verir, "tam 1"i uygulama sağlar. Bileşik FK hedefi: UNIQUE (tenant_id, id).
 * Yalnızca @orbit/authz infrastructure'ı dokunur (kaynak taraması testi: module-table-ownership).
 */
export const permissionSchemes = pgTable(
  'permission_schemes',
  {
    id: uuid('id').primaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id),
    name: text('name').notNull(),
    description: text('description'),
    isDefault: boolean('is_default').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('permission_schemes_tenant_id_id_key').on(t.tenantId, t.id),
    uniqueIndex('permission_schemes_name').on(t.tenantId, sql`lower(${t.name})`),
    uniqueIndex('permission_schemes_default')
      .on(t.tenantId)
      .where(sql`is_default`),
  ],
);

export type PermissionSchemeRow = typeof permissionSchemes.$inferSelect;
export type PermissionSchemeInsert = typeof permissionSchemes.$inferInsert;

/** PG `bytea` (Drizzle'da yerleşik tip yok): `condition_hash` 32 baytlık sha256 özeti (bkz. migrations/0004). */
const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => 'bytea' });

export type GranteeTypeColumn =
  'anyone_logged_in' | 'user' | 'group' | 'project_role' | 'project_lead' | 'assignee' | 'reporter';

/** Koşul satırı: `[{ field, in }]` (VE); `[]` = koşulsuz. Domain normalize eder (jsonb eşitliği sıraya duyarlı). */
export interface GrantConditionColumn {
  field: string;
  in: string[];
}

/**
 * Grant = (permission, grantee tipi[, grantee id][, koşul]). `permission_grants_unique` NULLS NOT DISTINCT:
 * grantee_id NULL olan anyone/lead/assignee/reporter grant'leri de tekil. grantee_id polimorfik → FK yok.
 */
export const permissionGrants = pgTable(
  'permission_grants',
  {
    id: uuid('id').primaryKey(),
    tenantId: uuid('tenant_id').notNull(),
    schemeId: uuid('scheme_id').notNull(),
    permission: text('permission').notNull(),
    granteeType: text('grantee_type').notNull().$type<GranteeTypeColumn>(),
    granteeId: uuid('grantee_id'),
    condition: jsonb('condition').notNull().default([]).$type<GrantConditionColumn[]>(),
    /**
     * `permission_grants_unique`in anahtarı (migrations/0004, BL-03/BL-169): jsonb `condition` btree'nin 2 704 B
     * girdi sınırını sözleşme zarfı içinde aşıyordu (54000 → 500). GENERATED ALWAYS — uygulama yazmaz,
     * `ON CONFLICT` hedefi budur (`condition` hedefi 42P10 verir).
     */
    conditionHash: bytea('condition_hash')
      .notNull()
      .generatedAlwaysAs(sql`sha256(replace(condition::text, chr(92), chr(92) || chr(92))::bytea)`),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    createdBy: uuid('created_by'),
  },
  (t) => [
    foreignKey({
      columns: [t.tenantId, t.schemeId],
      foreignColumns: [permissionSchemes.tenantId, permissionSchemes.id],
      name: 'permission_grants_tenant_id_scheme_id_fkey',
    }).onDelete('cascade'),
    unique('permission_grants_unique')
      .on(t.tenantId, t.schemeId, t.permission, t.granteeType, t.granteeId, t.conditionHash)
      .nullsNotDistinct(),
    index('permission_grants_by_grantee')
      .on(t.tenantId, t.granteeType, t.granteeId)
      .where(sql`grantee_id IS NOT NULL`),
    index('permission_grants_by_permission').on(
      t.tenantId,
      t.permission,
      t.granteeType,
      t.granteeId,
      t.schemeId,
    ),
    check('permission_grants_condition_check', sql`jsonb_typeof(${t.condition}) = 'array'`),
    // kaba son hat (BL-168); hassas tavan contracts'ta (CONDITION_MAX_BYTES 16 KiB) — bkz. migrations/0004
    check(
      'permission_grants_condition_size_check',
      sql`octet_length(${t.condition}::text) <= 24576`,
    ),
    check(
      'permission_grants_grantee_type_check',
      sql`${t.granteeType} IN ('anyone_logged_in', 'user', 'group', 'project_role', 'project_lead', 'assignee', 'reporter')`,
    ),
    check(
      'permission_grants_grantee_id_check',
      sql`(${t.granteeType} IN ('user', 'group', 'project_role')) = (${t.granteeId} IS NOT NULL)`,
    ),
  ],
);

export type PermissionGrantRow = typeof permissionGrants.$inferSelect;
export type PermissionGrantInsert = typeof permissionGrants.$inferInsert;

/** Proje → scheme ataması (ADR-0004 K1). Satır yoksa tenant varsayılanı (güvenlik ağı). RESTRICT: kullanılan scheme silinemez. */
export const projectPermissionSchemes = pgTable(
  'project_permission_schemes',
  {
    tenantId: uuid('tenant_id').notNull(),
    projectId: uuid('project_id').notNull(),
    schemeId: uuid('scheme_id').notNull(),
    assignedAt: timestamp('assigned_at', { withTimezone: true }).notNull().defaultNow(),
    assignedBy: uuid('assigned_by'),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.projectId] }),
    foreignKey({
      columns: [t.tenantId, t.schemeId],
      foreignColumns: [permissionSchemes.tenantId, permissionSchemes.id],
      name: 'project_permission_schemes_tenant_id_scheme_id_fkey',
    }).onDelete('restrict'),
    index('project_permission_schemes_by_scheme').on(t.tenantId, t.schemeId),
  ],
);

export type ProjectPermissionSchemeRow = typeof projectPermissionSchemes.$inferSelect;
export type ProjectPermissionSchemeInsert = typeof projectPermissionSchemes.$inferInsert;
