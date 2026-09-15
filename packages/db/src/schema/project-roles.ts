import { sql } from 'drizzle-orm';
import {
  check,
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

import { tenants } from './tenants.js';

/**
 * Proje rolleri (migrations/0003_authz.sql; standart RLS, ADR-0004). Yerleşik `admin|developer|viewer`
 * (`builtin_key`, silinemez/adı değişmez) + tenant'ın özel rolleri. Bileşik FK hedefi: UNIQUE (tenant_id, id).
 * Yalnızca @orbit/authz infrastructure'ı dokunur (kaynak taraması testi: module-table-ownership).
 */
export const projectRoles = pgTable(
  'project_roles',
  {
    id: uuid('id').primaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id),
    name: text('name').notNull(),
    description: text('description'),
    builtinKey: text('builtin_key').$type<'admin' | 'developer' | 'viewer'>(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('project_roles_tenant_id_id_key').on(t.tenantId, t.id),
    uniqueIndex('project_roles_name').on(t.tenantId, sql`lower(${t.name})`),
    uniqueIndex('project_roles_builtin')
      .on(t.tenantId, t.builtinKey)
      .where(sql`builtin_key IS NOT NULL`),
    check(
      'project_roles_builtin_key_check',
      sql`${t.builtinKey} IN ('admin', 'developer', 'viewer')`,
    ),
  ],
);

export type ProjectRoleRow = typeof projectRoles.$inferSelect;
export type ProjectRoleInsert = typeof projectRoles.$inferInsert;

/** Proje × rol × aktör (user|group). project_id/actor_id FK'sız (çapraz modül); tutarlılık cleanup consumer'ında. */
export const projectRoleActors = pgTable(
  'project_role_actors',
  {
    tenantId: uuid('tenant_id').notNull(),
    projectId: uuid('project_id').notNull(),
    roleId: uuid('role_id').notNull(),
    actorType: text('actor_type').notNull().$type<'user' | 'group'>(),
    actorId: uuid('actor_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    createdBy: uuid('created_by'),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.projectId, t.roleId, t.actorType, t.actorId] }),
    foreignKey({
      columns: [t.tenantId, t.roleId],
      foreignColumns: [projectRoles.tenantId, projectRoles.id],
      name: 'project_role_actors_tenant_id_role_id_fkey',
    }).onDelete('cascade'),
    index('project_role_actors_by_actor').on(
      t.tenantId,
      t.actorType,
      t.actorId,
      t.projectId,
      t.roleId,
    ),
    index('project_role_actors_by_role').on(t.tenantId, t.roleId),
    check('project_role_actors_actor_type_check', sql`${t.actorType} IN ('user', 'group')`),
  ],
);

export type ProjectRoleActorRow = typeof projectRoleActors.$inferSelect;
export type ProjectRoleActorInsert = typeof projectRoleActors.$inferInsert;
