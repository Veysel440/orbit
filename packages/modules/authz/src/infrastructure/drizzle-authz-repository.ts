import type { GranteeType, Permission, RoleActor } from '@orbit/contracts';
import { anyUuid, createdBefore, drizzleTx, forTenant, schema } from '@orbit/db';
import { InternalError, NotFoundError } from '@orbit/core';
import { and, asc, eq, getTableName, inArray, or, sql, type SQL } from 'drizzle-orm';

import type { AuthzCtx } from '../application/context.js';
import type { AuthzRepository, NewGrant, RoleActorRow } from '../application/ports.js';
import type { EffectiveRule } from '../domain/effective.js';
import type { ProjectRole } from '../domain/role.js';
import type { Grant, GrantSpec, PermissionScheme } from '../domain/scheme.js';
import { translatePgErrors } from './pg-errors.js';

/**
 * AuthzRepository — Drizzle üzerinden (ADR-0001/0004: authz tablolarına YALNIZCA bu dosya dokunur;
 * kaynak taraması testi packages/db/test/unit/module-table-ownership.test.ts). Tüm çağrılar çağıranın
 * `db.tenant()` tutamağıyla; okuma/güncelleme/silme İKİ hatla izole (BL-94, K-03): RLS + her ifadede
 * `forTenant(<tablo>, ctx.tx)` (kaynak taraması: packages/db/test/unit/repository-tenant-filter.test.ts);
 * `tenant_id` yazımlarda ctx'ten (WITH CHECK = GUC).
 * PG hata eşlemesi (plan §5.5): 23505 → ConflictError, 23503 → ValidationError/ConflictError (RESTRICT).
 */

const {
  projectRoles,
  projectRoleActors,
  permissionSchemes,
  permissionGrants,
  projectPermissionSchemes,
} = schema;

type RoleRow = typeof projectRoles.$inferSelect;
type SchemeRow = typeof permissionSchemes.$inferSelect;
type GrantRow = typeof permissionGrants.$inferSelect;

function toRole(row: RoleRow): ProjectRole {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    builtinKey: row.builtinKey,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function toScheme(row: SchemeRow): PermissionScheme {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    isDefault: row.isDefault,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function toGrant(row: GrantRow): Grant {
  return {
    id: row.id,
    schemeId: row.schemeId,
    permission: row.permission as Permission,
    granteeType: row.granteeType as GranteeType,
    granteeId: row.granteeId,
    condition: row.condition.map((clause) => ({
      field: clause.field as Grant['condition'][number]['field'],
      in: [...clause.in],
    })),
    createdAt: row.createdAt,
    createdBy: row.createdBy,
  };
}

function toRule(
  row: Pick<GrantRow, 'permission' | 'granteeType' | 'granteeId' | 'condition'>,
): EffectiveRule {
  return {
    permission: row.permission as Permission,
    granteeType: row.granteeType as GranteeType,
    granteeId: row.granteeId,
    condition: row.condition.map((clause) => ({
      field: clause.field as EffectiveRule['condition'][number]['field'],
      in: [...clause.in],
    })),
  };
}

/** Domain `readonly string[]` → jsonb sütun tipi (mutable dizi). */
function toConditionColumn(grant: Pick<Grant, 'condition'>): schema.GrantConditionColumn[] {
  return grant.condition.map((clause) => ({ field: clause.field, in: [...clause.in] }));
}

const ROLE_UNIQUE = 'Bu adla bir rol zaten var';
const SCHEME_UNIQUE = 'Bu adla bir scheme zaten var (ya da varsayılan yarışı)';
const GRANT_UNIQUE = 'Aynı grant zaten var';

/** Aktör eşleşmesi: user=u ∨ group∈G (G boşsa yalnızca user). */
function actorMatches(userId: string, groupIds: readonly string[]) {
  const user = and(eq(projectRoleActors.actorType, 'user'), eq(projectRoleActors.actorId, userId));
  if (groupIds.length === 0) return user;
  return or(
    user,
    and(
      eq(projectRoleActors.actorType, 'group'),
      inArray(projectRoleActors.actorId, [...groupIds]),
    ),
  );
}

/** Grant satırı: `created_at` = DB `clock_timestamp()` (A7b S2 — uzlaştırma sınırıyla aynı saat). */
function grantRow(ctx: AuthzCtx, grant: NewGrant) {
  return {
    ...grant,
    condition: toConditionColumn(grant),
    tenantId: ctx.tx.tenantId,
    createdAt: sql`clock_timestamp()`,
  };
}

/** Tek çok satırlı INSERT; dönen grant'ler girdi sırasıyla, `createdAt` DB'den (S2). */
function insertGrants(ctx: AuthzCtx, grants: readonly NewGrant[]): Promise<Grant[]> {
  if (grants.length === 0) return Promise.resolve([]);
  return translatePgErrors(
    async () => {
      const rows = await drizzleTx(ctx.tx)
        .insert(permissionGrants)
        .values(grants.map((grant) => grantRow(ctx, grant)))
        .returning({ id: permissionGrants.id, createdAt: permissionGrants.createdAt });
      // anahtar küçük harf (uuid kanonik); düz INSERT her satırı döndürür — eksik satır iç hata (uygulama saatine düşmez)
      const stamped = new Map(rows.map((row) => [row.id.toLowerCase(), row.createdAt]));
      return grants.map((grant) => {
        const createdAt = stamped.get(grant.id.toLowerCase());
        if (!createdAt) throw new InternalError('grant insert: RETURNING satırı eksik');
        return { ...grant, createdAt };
      });
    },
    { unique: GRANT_UNIQUE, foreignKey: 'Scheme bulunamadı' },
  );
}

/**
 * Çok satırlı grant silmesinin ilk adımı: satırları `ORDER BY id FOR UPDATE` ile kilitler (İ1) — replace / roles.delete /
 * cleanup aynı satır kümesine farklı tarama sırasıyla girip iki satırlı döngü kuramaz. Silme AYRI ifadede, kilitlenen
 * id'lerle (`= ANY`): tek ifadeli `DELETE … WHERE id IN (SELECT … FOR UPDATE)` tenant tahmini bayatken Semi Join'de
 * LockRows'u dış satır başına yeniden tarıyordu (BL-202: 15k grant'ta N=1000 → 3,6 s). Bedel +1 RTT.
 */
async function lockGrantIdsInOrder(ctx: AuthzCtx, where: SQL | undefined): Promise<string[]> {
  // koşulsuz çağrı tenant'ın TÜM grant'lerini kilitleyip silerdi — çağıran hatası
  if (!where) throw new InternalError('grant silme: koşul yok');
  const rows = await drizzleTx(ctx.tx)
    .select({ id: permissionGrants.id })
    .from(permissionGrants)
    .where(and(forTenant(permissionGrants, ctx.tx), where))
    .orderBy(asc(permissionGrants.id))
    .for('update');
  return rows.map((row) => row.id);
}

/** Kilitlenmiş id'lerin silinmesi (ikinci adım). */
function deleteLockedGrants(ctx: AuthzCtx, ids: readonly string[]) {
  return drizzleTx(ctx.tx)
    .delete(permissionGrants)
    .where(and(forTenant(permissionGrants, ctx.tx), anyUuid(permissionGrants.id, ids)));
}

export function createDrizzleAuthzRepository(): AuthzRepository {
  return {
    roles: {
      async list(ctx) {
        const rows = await drizzleTx(ctx.tx)
          .select()
          .from(projectRoles)
          .where(forTenant(projectRoles, ctx.tx))
          .orderBy(asc(projectRoles.createdAt), asc(projectRoles.id));
        return rows.map(toRole);
      },
      async findById(ctx, roleId, opts) {
        const query = drizzleTx(ctx.tx)
          .select()
          .from(projectRoles)
          .where(and(forTenant(projectRoles, ctx.tx), eq(projectRoles.id, roleId)))
          .limit(1);
        const lock = opts?.lock;
        const [row] = lock
          ? await query.for(lock === 'update' ? 'update' : 'key share')
          : await query;
        return row ? toRole(row) : null;
      },
      // BG-66: project_role grantee'lerini sabitler (FK emülasyonu); ORDER BY id → kilitler id sırasıyla
      async existingIds(ctx, roleIds, opts) {
        if (roleIds.length === 0) return [];
        const query = drizzleTx(ctx.tx)
          .select({ id: projectRoles.id })
          .from(projectRoles)
          .where(and(forTenant(projectRoles, ctx.tx), anyUuid(projectRoles.id, roleIds)))
          .orderBy(asc(projectRoles.id));
        const rows = opts?.lock === 'key_share' ? await query.for('key share') : await query;
        return rows.map((r) => r.id);
      },
      async findBuiltin(ctx, key) {
        const [row] = await drizzleTx(ctx.tx)
          .select()
          .from(projectRoles)
          .where(and(forTenant(projectRoles, ctx.tx), eq(projectRoles.builtinKey, key)))
          .limit(1);
        return row ? toRole(row) : null;
      },
      async findByName(ctx, name) {
        const [row] = await drizzleTx(ctx.tx)
          .select()
          .from(projectRoles)
          .where(
            and(forTenant(projectRoles, ctx.tx), sql`lower(${projectRoles.name}) = lower(${name})`),
          )
          .limit(1);
        return row ? toRole(row) : null;
      },
      async count(ctx) {
        const [row] = await drizzleTx(ctx.tx)
          .select({ count: sql<number>`count(*)::int` })
          .from(projectRoles)
          .where(forTenant(projectRoles, ctx.tx));
        return row?.count ?? 0;
      },
      insert(ctx, role) {
        return translatePgErrors(
          async () => {
            await drizzleTx(ctx.tx)
              .insert(projectRoles)
              .values({ ...role, tenantId: ctx.tx.tenantId });
          },
          { unique: ROLE_UNIQUE },
        );
      },
      async insertIfAbsent(ctx, roles) {
        if (roles.length === 0) return 0;
        // hedefsiz DO NOTHING: builtin partial unique VEYA ad çakışması → sessiz (provisioning idempotent)
        const rows = await drizzleTx(ctx.tx)
          .insert(projectRoles)
          .values(roles.map((role) => ({ ...role, tenantId: ctx.tx.tenantId })))
          .onConflictDoNothing()
          .returning({ id: projectRoles.id });
        return rows.length;
      },
      update(ctx, roleId, patch) {
        return translatePgErrors(
          async () => {
            const [row] = await drizzleTx(ctx.tx)
              .update(projectRoles)
              .set(patch)
              .where(and(forTenant(projectRoles, ctx.tx), eq(projectRoles.id, roleId)))
              .returning();
            return row ? toRole(row) : null;
          },
          { unique: ROLE_UNIQUE },
        );
      },
      async delete(ctx, roleId) {
        const rows = await drizzleTx(ctx.tx)
          .delete(projectRoles)
          .where(and(forTenant(projectRoles, ctx.tx), eq(projectRoles.id, roleId)))
          .returning({ id: projectRoles.id });
        return rows.length > 0;
      },
    },

    roleActors: {
      async listForProject(ctx, projectId) {
        const rows = await drizzleTx(ctx.tx)
          .select({
            roleId: projectRoleActors.roleId,
            type: projectRoleActors.actorType,
            id: projectRoleActors.actorId,
          })
          .from(projectRoleActors)
          .where(
            and(forTenant(projectRoleActors, ctx.tx), eq(projectRoleActors.projectId, projectId)),
          )
          .orderBy(
            asc(projectRoleActors.roleId),
            asc(projectRoleActors.actorType),
            asc(projectRoleActors.actorId),
          );
        return rows satisfies RoleActorRow[];
      },
      async listForProjectRole(ctx, projectId, roleId) {
        const rows = await drizzleTx(ctx.tx)
          .select({ type: projectRoleActors.actorType, id: projectRoleActors.actorId })
          .from(projectRoleActors)
          .where(
            and(
              forTenant(projectRoleActors, ctx.tx),
              eq(projectRoleActors.projectId, projectId),
              eq(projectRoleActors.roleId, roleId),
            ),
          )
          .orderBy(asc(projectRoleActors.actorType), asc(projectRoleActors.actorId));
        return rows satisfies RoleActor[];
      },
      async listForRole(ctx, roleId) {
        const rows = await drizzleTx(ctx.tx)
          .select({
            projectId: projectRoleActors.projectId,
            type: projectRoleActors.actorType,
            id: projectRoleActors.actorId,
          })
          .from(projectRoleActors)
          .where(and(forTenant(projectRoleActors, ctx.tx), eq(projectRoleActors.roleId, roleId)));
        return rows;
      },
      insertMany(ctx, projectId, roleId, actors, createdBy) {
        if (actors.length === 0) return Promise.resolve();
        return translatePgErrors(
          async () => {
            await drizzleTx(ctx.tx)
              .insert(projectRoleActors)
              .values(
                actors.map((actor) => ({
                  tenantId: ctx.tx.tenantId,
                  projectId,
                  roleId,
                  actorType: actor.type,
                  actorId: actor.id,
                  createdBy,
                  // ifade anı DB saati (A7b S2): tx başlangıcı `now()` değil — davetten önce başlamış tx'in davetten
                  // sonra yazdığı satır `since`'ten sonra damgalanır
                  createdAt: sql`clock_timestamp()`,
                })),
              )
              .onConflictDoNothing();
          },
          { foreignKey: 'Rol bulunamadı' },
        );
      },
      async deleteMany(ctx, projectId, roleId, actors) {
        // tek ifade (≤ 5000 aktör): user ve group id listeleriyle iki `= ANY($::uuid[])` (N bind'lik IN değil — A7b)
        const userIds = actors.filter((a) => a.type === 'user').map((a) => a.id);
        const groupIds = actors.filter((a) => a.type === 'group').map((a) => a.id);
        const byType = [
          ...(userIds.length > 0
            ? [
                and(
                  eq(projectRoleActors.actorType, 'user'),
                  anyUuid(projectRoleActors.actorId, userIds),
                ),
              ]
            : []),
          ...(groupIds.length > 0
            ? [
                and(
                  eq(projectRoleActors.actorType, 'group'),
                  anyUuid(projectRoleActors.actorId, groupIds),
                ),
              ]
            : []),
        ];
        if (byType.length === 0) return;
        await drizzleTx(ctx.tx)
          .delete(projectRoleActors)
          .where(
            and(
              forTenant(projectRoleActors, ctx.tx),
              eq(projectRoleActors.projectId, projectId),
              eq(projectRoleActors.roleId, roleId),
              or(...byType),
            ),
          );
      },
      async deleteByActor(ctx, actor, opts) {
        const rows = await drizzleTx(ctx.tx)
          .delete(projectRoleActors)
          .where(
            and(
              forTenant(projectRoleActors, ctx.tx),
              eq(projectRoleActors.actorType, actor.type),
              eq(projectRoleActors.actorId, actor.id),
              createdBefore(projectRoleActors.createdAt, opts?.createdBefore),
            ),
          )
          .returning({ roleId: projectRoleActors.roleId });
        return rows.length;
      },
      async deleteByProject(ctx, projectId) {
        const rows = await drizzleTx(ctx.tx)
          .delete(projectRoleActors)
          .where(
            and(forTenant(projectRoleActors, ctx.tx), eq(projectRoleActors.projectId, projectId)),
          )
          .returning({ roleId: projectRoleActors.roleId });
        return rows.length;
      },
    },

    schemes: {
      async list(ctx) {
        const rows = await drizzleTx(ctx.tx)
          .select({
            scheme: permissionSchemes,
            // dış sütun açıkça nitelenir (identity groups.list notu)
            projectCount: sql<number>`(SELECT count(*)::int FROM ${projectPermissionSchemes} WHERE ${forTenant(projectPermissionSchemes, ctx.tx)} AND ${sql.identifier(getTableName(projectPermissionSchemes))}.${sql.identifier('scheme_id')} = ${sql.identifier(getTableName(permissionSchemes))}.${sql.identifier('id')})`,
          })
          .from(permissionSchemes)
          .where(forTenant(permissionSchemes, ctx.tx))
          .orderBy(asc(permissionSchemes.createdAt), asc(permissionSchemes.id));
        return rows.map((row) => ({ ...toScheme(row.scheme), projectCount: row.projectCount }));
      },
      async findById(ctx, schemeId) {
        const [row] = await drizzleTx(ctx.tx)
          .select()
          .from(permissionSchemes)
          .where(and(forTenant(permissionSchemes, ctx.tx), eq(permissionSchemes.id, schemeId)))
          .limit(1);
        return row ? toScheme(row) : null;
      },
      async findByIdForUpdate(ctx, schemeId) {
        // NO KEY UPDATE: grant insert'lerinin FK `FOR KEY SHARE` kilidiyle çakışmaz; aynı scheme'in grant
        // yazıcılarını sıraya dizer (BL-189)
        const [row] = await drizzleTx(ctx.tx)
          .select()
          .from(permissionSchemes)
          .where(and(forTenant(permissionSchemes, ctx.tx), eq(permissionSchemes.id, schemeId)))
          .limit(1)
          .for('no key update');
        return row ? toScheme(row) : null;
      },
      async findDefault(ctx) {
        const [row] = await drizzleTx(ctx.tx)
          .select()
          .from(permissionSchemes)
          .where(and(forTenant(permissionSchemes, ctx.tx), eq(permissionSchemes.isDefault, true)))
          .limit(1);
        return row ? toScheme(row) : null;
      },
      async findByName(ctx, name) {
        const [row] = await drizzleTx(ctx.tx)
          .select()
          .from(permissionSchemes)
          .where(
            and(
              forTenant(permissionSchemes, ctx.tx),
              sql`lower(${permissionSchemes.name}) = lower(${name})`,
            ),
          )
          .limit(1);
        return row ? toScheme(row) : null;
      },
      async count(ctx) {
        const [row] = await drizzleTx(ctx.tx)
          .select({ count: sql<number>`count(*)::int` })
          .from(permissionSchemes)
          .where(forTenant(permissionSchemes, ctx.tx));
        return row?.count ?? 0;
      },
      insert(ctx, scheme) {
        return translatePgErrors(
          async () => {
            await drizzleTx(ctx.tx)
              .insert(permissionSchemes)
              .values({ ...scheme, tenantId: ctx.tx.tenantId });
          },
          { unique: SCHEME_UNIQUE },
        );
      },
      async insertDefaultIfAbsent(ctx, scheme) {
        const rows = await drizzleTx(ctx.tx)
          .insert(permissionSchemes)
          .values({ ...scheme, isDefault: true, tenantId: ctx.tx.tenantId })
          .onConflictDoNothing()
          .returning({ id: permissionSchemes.id });
        return rows.length > 0;
      },
      update(ctx, schemeId, patch) {
        return translatePgErrors(
          async () => {
            const [row] = await drizzleTx(ctx.tx)
              .update(permissionSchemes)
              .set(patch)
              .where(and(forTenant(permissionSchemes, ctx.tx), eq(permissionSchemes.id, schemeId)))
              .returning();
            return row ? toScheme(row) : null;
          },
          { unique: SCHEME_UNIQUE },
        );
      },
      delete(ctx, schemeId) {
        return translatePgErrors(
          async () => {
            // is_default = false koşulu: eşzamanlı setDefault (satır kilidi bekler, WHERE yeni sürümle yeniden
            // değerlendirilir) → 0 satır → uygulama 409; tenant asla varsayılansız kalmaz (security review M1)
            const rows = await drizzleTx(ctx.tx)
              .delete(permissionSchemes)
              .where(
                and(
                  forTenant(permissionSchemes, ctx.tx),
                  eq(permissionSchemes.id, schemeId),
                  eq(permissionSchemes.isDefault, false),
                ),
              )
              .returning({ id: permissionSchemes.id });
            return rows.length > 0;
          },
          { foreignKey: 'Scheme projelere atanmış (RESTRICT)', foreignKeyAsConflict: true },
        );
      },
      setDefault(ctx, { fromId, toId, at }) {
        return translatePgErrors(
          async () => {
            // mevcut varsayılanı kilitle → önce eskiyi false (partial unique'e takılmamak için), sonra yeniyi true
            await drizzleTx(ctx.tx).execute(
              sql`SELECT id FROM ${permissionSchemes}
                  WHERE ${forTenant(permissionSchemes, ctx.tx)} AND id = ${fromId} FOR UPDATE`,
            );
            await drizzleTx(ctx.tx)
              .update(permissionSchemes)
              .set({ isDefault: false, updatedAt: at })
              .where(
                and(
                  forTenant(permissionSchemes, ctx.tx),
                  eq(permissionSchemes.id, fromId),
                  eq(permissionSchemes.isDefault, true),
                ),
              );
            const rows = await drizzleTx(ctx.tx)
              .update(permissionSchemes)
              .set({ isDefault: true, updatedAt: at })
              .where(and(forTenant(permissionSchemes, ctx.tx), eq(permissionSchemes.id, toId)))
              .returning({ id: permissionSchemes.id });
            if (rows.length === 0) throw new NotFoundError('Permission scheme not found');
          },
          { unique: 'Varsayılan scheme eşzamanlı değiştirildi; tekrar deneyin' },
        );
      },
    },

    grants: {
      async listForScheme(ctx, schemeId) {
        const rows = await drizzleTx(ctx.tx)
          .select()
          .from(permissionGrants)
          .where(and(forTenant(permissionGrants, ctx.tx), eq(permissionGrants.schemeId, schemeId)))
          .orderBy(asc(permissionGrants.createdAt), asc(permissionGrants.id));
        return rows.map(toGrant);
      },
      async count(ctx, schemeId) {
        const [row] = await drizzleTx(ctx.tx)
          .select({ count: sql<number>`count(*)::int` })
          .from(permissionGrants)
          .where(and(forTenant(permissionGrants, ctx.tx), eq(permissionGrants.schemeId, schemeId)));
        return row?.count ?? 0;
      },
      async insert(ctx, grant) {
        const [stored] = await insertGrants(ctx, [grant]);
        if (!stored) throw new InternalError('grant insert: satır dönmedi');
        return stored;
      },
      insertMany(ctx, grants) {
        return insertGrants(ctx, grants);
      },
      async insertIfAbsent(ctx, grants) {
        if (grants.length === 0) return 0;
        // bilinmeyen scheme (23503) ham PG hatası sızmasın → ValidationError (A2 sözleşme testi)
        return translatePgErrors(
          async () => {
            const rows = await drizzleTx(ctx.tx)
              .insert(permissionGrants)
              .values(grants.map((grant) => grantRow(ctx, grant)))
              // hedef `condition` DEĞİL `condition_hash`: UNIQUE 0004 ile hash'e taşındı (BL-03); `condition`
              // hedefi bu index'e uymaz → 42P10 (ölçüldü)
              .onConflictDoNothing({
                target: [
                  permissionGrants.tenantId,
                  permissionGrants.schemeId,
                  permissionGrants.permission,
                  permissionGrants.granteeType,
                  permissionGrants.granteeId,
                  permissionGrants.conditionHash,
                ],
              })
              .returning({ id: permissionGrants.id });
            return rows.length;
          },
          { foreignKey: 'Scheme bulunamadı' },
        );
      },
      async findById(ctx, schemeId, grantId) {
        const [row] = await drizzleTx(ctx.tx)
          .select()
          .from(permissionGrants)
          .where(
            and(
              forTenant(permissionGrants, ctx.tx),
              eq(permissionGrants.schemeId, schemeId),
              eq(permissionGrants.id, grantId),
            ),
          )
          .limit(1);
        return row ? toGrant(row) : null;
      },
      async residueGranteeIds(ctx, schemeId, bounds) {
        if (bounds.length === 0) return [];
        // (kullanıcı, sınır) çiftleri tek `unnest` ile; karşılaştırma µs, SQL'de (JS `Date` ms'e kırpar — BL-200 delta)
        const rows = (await drizzleTx(ctx.tx).execute(sql`
          SELECT DISTINCT ${permissionGrants.granteeId} AS "granteeId"
            FROM ${permissionGrants}
            JOIN unnest(${sql.param(bounds.map((b) => b.userId))}::uuid[],
                        ${sql.param(bounds.map((b) => b.before))}::text[]) AS bound(user_id, before)
              ON ${permissionGrants.granteeId} = bound.user_id
           WHERE ${forTenant(permissionGrants, ctx.tx)}
             AND ${permissionGrants.schemeId} = ${schemeId}
             AND ${permissionGrants.granteeType} = 'user'
             AND ${permissionGrants.createdAt} < bound.before::timestamptz
           ORDER BY 1`)) as unknown as Array<{
          granteeId: string;
        }>;
        return rows.map((row) => row.granteeId);
      },
      async deleteMany(ctx, grantIds) {
        if (grantIds.length === 0) return [];
        const locked = await lockGrantIdsInOrder(ctx, anyUuid(permissionGrants.id, grantIds));
        if (locked.length === 0) return [];
        const rows = await deleteLockedGrants(ctx, locked).returning({ id: permissionGrants.id });
        return rows.map((row) => row.id);
      },
      async deleteByGrantee(ctx, granteeType, granteeId, opts) {
        const locked = await lockGrantIdsInOrder(
          ctx,
          and(
            eq(permissionGrants.granteeType, granteeType),
            eq(permissionGrants.granteeId, granteeId),
            createdBefore(permissionGrants.createdAt, opts?.createdBefore),
          ),
        );
        if (locked.length === 0) return [];
        const rows = await deleteLockedGrants(ctx, locked).returning();
        return rows.map(toGrant);
      },
    },

    assignments: {
      async get(ctx, projectId) {
        const [row] = await drizzleTx(ctx.tx)
          .select({
            schemeId: projectPermissionSchemes.schemeId,
            assignedAt: projectPermissionSchemes.assignedAt,
          })
          .from(projectPermissionSchemes)
          .where(
            and(
              forTenant(projectPermissionSchemes, ctx.tx),
              eq(projectPermissionSchemes.projectId, projectId),
            ),
          )
          .limit(1);
        return row ?? null;
      },
      async listAll(ctx) {
        const rows = await drizzleTx(ctx.tx)
          .select({
            projectId: projectPermissionSchemes.projectId,
            schemeId: projectPermissionSchemes.schemeId,
          })
          .from(projectPermissionSchemes)
          .where(forTenant(projectPermissionSchemes, ctx.tx));
        return new Map(rows.map((row) => [row.projectId, row.schemeId]));
      },
      async countForScheme(ctx, schemeId) {
        const [row] = await drizzleTx(ctx.tx)
          .select({ count: sql<number>`count(*)::int` })
          .from(projectPermissionSchemes)
          .where(
            and(
              forTenant(projectPermissionSchemes, ctx.tx),
              eq(projectPermissionSchemes.schemeId, schemeId),
            ),
          );
        return row?.count ?? 0;
      },
      async count(ctx) {
        // ölçüldü (A6b db): tenant ön ekli `project_permission_schemes_by_scheme` üzerinde index-only; visibility map
        // yoksa ≤ tavan kadar heap fetch (1000 satırda ~1,1–1,7 ms)
        const [row] = await drizzleTx(ctx.tx)
          .select({ count: sql<number>`count(*)::int` })
          .from(projectPermissionSchemes)
          .where(forTenant(projectPermissionSchemes, ctx.tx));
        return row?.count ?? 0;
      },
      upsert(ctx, { projectId, schemeId, assignedBy, at }) {
        return translatePgErrors(
          async () => {
            await drizzleTx(ctx.tx)
              .insert(projectPermissionSchemes)
              .values({
                tenantId: ctx.tx.tenantId,
                projectId,
                schemeId,
                assignedBy,
                assignedAt: at,
              })
              .onConflictDoUpdate({
                target: [projectPermissionSchemes.tenantId, projectPermissionSchemes.projectId],
                set: { schemeId, assignedBy, assignedAt: at },
              });
          },
          { foreignKey: 'Scheme bulunamadı' },
        );
      },
      async delete(ctx, projectId) {
        const rows = await drizzleTx(ctx.tx)
          .delete(projectPermissionSchemes)
          .where(
            and(
              forTenant(projectPermissionSchemes, ctx.tx),
              eq(projectPermissionSchemes.projectId, projectId),
            ),
          )
          .returning({ projectId: projectPermissionSchemes.projectId });
        return rows.length > 0;
      },
    },

    effective: {
      /**
       * Tek sorgu (plan §7.5 "tek grants sorgusu"): scheme'in grant'lerinden aktöre uyanlar —
       * anyone/assignee/reporter (koşulsuz eşleşme; dinamikler issue'da çözülür), user=u, group∈G,
       * project_lead (isLead), project_role ∈ (u ∨ G)'nin bu projedeki rolleri. Index: permission_grants_unique
       * ön eki (tenant_id, scheme_id) + project_role_actors_by_actor.
       */
      async loadRules(ctx, query) {
        const roleSubquery = drizzleTx(ctx.tx)
          .select({ roleId: projectRoleActors.roleId })
          .from(projectRoleActors)
          .where(
            and(
              forTenant(projectRoleActors, ctx.tx),
              eq(projectRoleActors.projectId, query.projectId),
              actorMatches(query.userId, query.groupIds),
            ),
          );
        const conditions = [
          inArray(permissionGrants.granteeType, ['anyone_logged_in', 'assignee', 'reporter']),
          and(
            eq(permissionGrants.granteeType, 'user'),
            eq(permissionGrants.granteeId, query.userId),
          ),
          and(
            eq(permissionGrants.granteeType, 'project_role'),
            inArray(permissionGrants.granteeId, roleSubquery),
          ),
        ];
        if (query.groupIds.length > 0) {
          conditions.push(
            and(
              eq(permissionGrants.granteeType, 'group'),
              inArray(permissionGrants.granteeId, [...query.groupIds]),
            ),
          );
        }
        if (query.isLead) conditions.push(eq(permissionGrants.granteeType, 'project_lead'));
        const rows = await drizzleTx(ctx.tx)
          .select({
            permission: permissionGrants.permission,
            granteeType: permissionGrants.granteeType,
            granteeId: permissionGrants.granteeId,
            condition: permissionGrants.condition,
          })
          .from(permissionGrants)
          .where(
            and(
              forTenant(permissionGrants, ctx.tx),
              eq(permissionGrants.schemeId, query.schemeId),
              or(...conditions),
            ),
          )
          .orderBy(asc(permissionGrants.createdAt), asc(permissionGrants.id));
        return rows.map(toRule);
      },
    },

    browse: {
      async staticSchemeIds(ctx, userId, groupIds) {
        const conditions = [
          eq(permissionGrants.granteeType, 'anyone_logged_in'),
          and(eq(permissionGrants.granteeType, 'user'), eq(permissionGrants.granteeId, userId)),
        ];
        if (groupIds.length > 0) {
          conditions.push(
            and(
              eq(permissionGrants.granteeType, 'group'),
              inArray(permissionGrants.granteeId, [...groupIds]),
            ),
          );
        }
        const rows = await drizzleTx(ctx.tx)
          .selectDistinct({ schemeId: permissionGrants.schemeId })
          .from(permissionGrants)
          .where(
            and(
              forTenant(permissionGrants, ctx.tx),
              eq(permissionGrants.permission, 'project.browse'),
              or(...conditions),
            ),
          );
        return rows.map((row) => row.schemeId);
      },
      async roleProjectIds(ctx, userId, groupIds, defaultSchemeId) {
        // Önce aktörün (proje, rol, projenin scheme'i) üçlüleri (DISTINCT alt sorgu; pull-up engellenir), sonra
        // permission_grants_by_permission ile tam anahtar join. Doğrudan join: rolün TÜM grant'leri okunuyordu
        // (perf review #1: 213 ms / 140k buffer → 6.9 ms / 4k buffer, 5000 aktör × 176k grant ölçeğinde).
        const projectScheme = defaultSchemeId
          ? sql<string>`COALESCE(${projectPermissionSchemes.schemeId}, ${defaultSchemeId}::uuid)`
          : sql<string>`${projectPermissionSchemes.schemeId}`;
        const mine = drizzleTx(ctx.tx)
          .selectDistinct({
            projectId: projectRoleActors.projectId,
            roleId: projectRoleActors.roleId,
            schemeId: projectScheme.as('scheme_id'),
          })
          .from(projectRoleActors)
          .leftJoin(
            projectPermissionSchemes,
            and(
              eq(projectPermissionSchemes.tenantId, projectRoleActors.tenantId),
              eq(projectPermissionSchemes.projectId, projectRoleActors.projectId),
            ),
          )
          .where(and(forTenant(projectRoleActors, ctx.tx), actorMatches(userId, groupIds)))
          .as('mine');
        const rows = await drizzleTx(ctx.tx)
          .selectDistinct({ projectId: mine.projectId })
          .from(mine)
          .innerJoin(
            permissionGrants,
            and(
              // Drizzle sql-alias sütununu niteliksiz ("scheme_id") basar → belirsizlik; açık niteleme
              forTenant(permissionGrants, ctx.tx),
              eq(permissionGrants.schemeId, sql`"mine"."scheme_id"`),
              eq(permissionGrants.permission, 'project.browse'),
              eq(permissionGrants.granteeType, 'project_role'),
              eq(permissionGrants.granteeId, mine.roleId),
            ),
          );
        return rows.map((row) => row.projectId);
      },
      async leadSchemeIds(ctx) {
        const rows = await drizzleTx(ctx.tx)
          .selectDistinct({ schemeId: permissionGrants.schemeId })
          .from(permissionGrants)
          .where(
            and(
              forTenant(permissionGrants, ctx.tx),
              eq(permissionGrants.permission, 'project.browse'),
              eq(permissionGrants.granteeType, 'project_lead'),
            ),
          );
        return rows.map((row) => row.schemeId);
      },
      async grantsFor(ctx, schemeId, permission) {
        const rows = await drizzleTx(ctx.tx)
          .select({
            permission: permissionGrants.permission,
            granteeType: permissionGrants.granteeType,
            granteeId: permissionGrants.granteeId,
            condition: permissionGrants.condition,
          })
          .from(permissionGrants)
          .where(
            and(
              forTenant(permissionGrants, ctx.tx),
              eq(permissionGrants.schemeId, schemeId),
              eq(permissionGrants.permission, permission),
            ),
          );
        return rows.map(toRule) satisfies GrantSpec[];
      },
    },
  };
}
