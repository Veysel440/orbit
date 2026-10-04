import { InternalError } from '@orbit/core';
import type { TokenScope } from '@orbit/contracts';
import {
  anyUuid,
  dbInstant,
  drizzleExecutor,
  drizzleTx,
  forTenant,
  schema,
  type GlobalExecutor,
} from '@orbit/db';
import { and, asc, desc, eq, gt, ilike, isNull, lt, ne, or, sql, type SQL } from 'drizzle-orm';

import { assertPurgeBatchSize } from '../domain/session.js';
import type { Group } from '../domain/group.js';
import type { Membership } from '../domain/membership.js';
import type { Tenant } from '../domain/tenant.js';
import type { User } from '../domain/user.js';
import type {
  ApiTokenRecord,
  AuthLookup,
  IdentityLink,
  IdentityRepository,
  SessionRecord,
} from '../application/ports.js';
import { translatePgErrors } from './pg-errors.js';

/**
 * IdentityRepository — Drizzle üzerinden (ADR-0001: identity tablolarına yalnızca bu dosya dokunur).
 * Tenant tabloları çağıranın `db.tenant()` tutamağıyla okunur/yazılır ve İKİ hatla izole edilir (BL-54, K-03):
 * RLS policy + her ifadede `forTenant(<tablo>, tx)` (kaynak taraması: packages/db/test/unit/
 * repository-tenant-filter.test.ts). Global tablolar (tenants/users/user_identities) `GlobalExecutor` ile okunur.
 */

/** Son-admin invariant'ı için advisory lock modül sabiti (iki-int biçim: modül, tenant hash). */
export const ADMIN_GUARD_LOCK_KEY = 726_510_007;
/** Kullanıcı başına API token kapasitesi (BG-21) için advisory lock modül sabiti (iki-int biçim: modül, (tenant, user) hash). */
export const API_TOKEN_CAPACITY_LOCK_KEY = 726_510_008;

const { tenants, users, userIdentities, tenantMembers, groups, groupMembers, sessions, apiTokens } =
  schema;

type TenantRow = typeof tenants.$inferSelect;
type UserRow = typeof users.$inferSelect;
type MemberRow = typeof tenantMembers.$inferSelect;
type GroupRow = typeof groups.$inferSelect;
type SessionRow = typeof sessions.$inferSelect;
type ApiTokenRow = typeof apiTokens.$inferSelect;

function toTenant(row: TenantRow): Tenant {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    plan: row.plan as Tenant['plan'],
    settings: (row.settings ?? {}) as Tenant['settings'],
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    deletedAt: row.deletedAt,
  };
}

function toUser(row: UserRow): User {
  return {
    id: row.id,
    kind: row.kind,
    email: row.email,
    name: row.name,
    avatarUrl: row.avatarUrl,
    locale: row.locale,
    timezone: row.timezone,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function toMembership(row: MemberRow): Membership {
  return {
    tenantId: row.tenantId,
    userId: row.userId,
    status: row.status,
    isTenantAdmin: row.isTenantAdmin,
    invitedBy: row.invitedBy,
    invitedAt: row.invitedAt,
    joinedAt: row.joinedAt,
    suspendedAt: row.suspendedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function toGroup(row: GroupRow): Group {
  return {
    id: row.id,
    tenantId: row.tenantId,
    name: row.name,
    description: row.description,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function toSession(row: SessionRow): SessionRecord {
  return {
    id: row.id,
    tenantId: row.tenantId,
    userId: row.userId,
    secretHash: row.secretHash,
    method: row.method,
    ip: row.ip,
    userAgent: row.userAgent,
    createdAt: row.createdAt,
    lastSeenAt: row.lastSeenAt,
    expiresAt: row.expiresAt,
    revokedAt: row.revokedAt,
    revokeReason: row.revokeReason,
  };
}

function toApiToken(row: ApiTokenRow): ApiTokenRecord {
  return {
    id: row.id,
    tenantId: row.tenantId,
    userId: row.userId,
    name: row.name,
    secretHash: row.secretHash,
    tokenPrefix: row.tokenPrefix,
    scopes: row.scopes as TokenScope[],
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    lastUsedAt: row.lastUsedAt,
    expiresAt: row.expiresAt,
    revokedAt: row.revokedAt,
  };
}

/**
 * postgres.js sonucu etkilenen satır sayısını `count` ile taşır (DELETE'te `returning` yok). Sürücü sonucunun
 * şekli değişirse sessizce 0 dönmek kısmi purge'ü gizlerdi (döngü ilk turda kırılır) → yüksek sesle başarısız ol.
 */
function rowCountOf(result: unknown): number {
  const count = (result as { count?: unknown }).count;
  if (typeof count !== 'number') {
    throw new InternalError('DELETE sonucu satır sayısı taşımıyor (sürücü sözleşmesi değişti)');
  }
  return count;
}

/** ILIKE deseninde `%`/`_` kaçışı. */
function likePattern(q: string): string {
  return `%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
}

const authLookupColumns = {
  memberStatus: tenantMembers.status,
  memberIsAdmin: tenantMembers.isTenantAdmin,
  userKind: users.kind,
  tenantSlug: tenants.slug,
  tenantDeletedAt: tenants.deletedAt,
};

function toLookup(row: {
  memberStatus: MemberRow['status'];
  memberIsAdmin: boolean;
  userKind: UserRow['kind'];
  tenantSlug: string;
  tenantDeletedAt: Date | null;
}): AuthLookup {
  return {
    membership: { status: row.memberStatus, isTenantAdmin: row.memberIsAdmin },
    user: { kind: row.userKind },
    tenant: { slug: row.tenantSlug, deletedAt: row.tenantDeletedAt },
  };
}

export function createDrizzleIdentityRepository(): IdentityRepository {
  return {
    tenants: {
      async findBySlug(exec: GlobalExecutor, slug) {
        const [row] = await drizzleExecutor(exec)
          .select()
          .from(tenants)
          .where(eq(tenants.slug, slug))
          .limit(1);
        return row ? toTenant(row) : null;
      },
      async findById(exec: GlobalExecutor, id) {
        const [row] = await drizzleExecutor(exec)
          .select()
          .from(tenants)
          .where(eq(tenants.id, id))
          .limit(1);
        return row ? toTenant(row) : null;
      },
      async listActive(exec: GlobalExecutor) {
        return drizzleExecutor(exec)
          .select({ id: tenants.id, slug: tenants.slug })
          .from(tenants)
          .where(isNull(tenants.deletedAt))
          .orderBy(asc(tenants.id));
      },
      insert: (tx, tenant) =>
        translatePgErrors(
          async () => {
            await drizzleTx(tx).insert(tenants).values({
              id: tenant.id,
              slug: tenant.slug,
              name: tenant.name,
              plan: tenant.plan,
              settings: tenant.settings,
              createdAt: tenant.createdAt,
              updatedAt: tenant.updatedAt,
              deletedAt: tenant.deletedAt,
            });
          },
          { unique: 'Tenant slug zaten kullanımda' },
        ),
      async update(tx, id, patch) {
        // `tenants` RLS'siz (global): tek hat tutamak — yalnızca tutamağın kendi tenant satırı güncellenir (A1 review)
        const [row] = await drizzleTx(tx)
          .update(tenants)
          .set(patch)
          .where(and(eq(tenants.id, id), eq(tenants.id, tx.tenantId)))
          .returning();
        return row ? toTenant(row) : null;
      },
    },

    users: {
      async findById(exec: GlobalExecutor, id) {
        const [row] = await drizzleExecutor(exec)
          .select()
          .from(users)
          .where(eq(users.id, id))
          .limit(1);
        return row ? toUser(row) : null;
      },
      async findByEmail(exec: GlobalExecutor, email) {
        const [row] = await drizzleExecutor(exec)
          .select()
          .from(users)
          .where(sql`lower(${users.email}) = ${email.toLowerCase()}`)
          .limit(1);
        return row ? toUser(row) : null;
      },
      insert: (tx, user) =>
        translatePgErrors(
          async () => {
            await drizzleTx(tx).insert(users).values({
              id: user.id,
              kind: user.kind,
              email: user.email,
              name: user.name,
              avatarUrl: user.avatarUrl,
              locale: user.locale,
              timezone: user.timezone,
              createdAt: user.createdAt,
              updatedAt: user.updatedAt,
            });
          },
          { unique: 'Bu e-posta adresi zaten kayıtlı' },
        ),
      update: (tx, id, patch) =>
        translatePgErrors(
          async () => {
            const [row] = await drizzleTx(tx)
              .update(users)
              .set(patch)
              .where(eq(users.id, id))
              .returning();
            return row ? toUser(row) : null;
          },
          { unique: 'Bu e-posta adresi zaten kayıtlı' },
        ),
      async findLink(exec: GlobalExecutor, issuer, subject) {
        const [row] = await drizzleExecutor(exec)
          .select()
          .from(userIdentities)
          .where(and(eq(userIdentities.issuer, issuer), eq(userIdentities.subject, subject)))
          .limit(1);
        return row ? (row as IdentityLink) : null;
      },
      insertLink: (tx, link) =>
        translatePgErrors(
          async () => {
            await drizzleTx(tx).insert(userIdentities).values(link);
          },
          { unique: 'Bu kimlik zaten bağlı' },
        ),
      async touchLink(tx, id, patch) {
        await drizzleTx(tx).update(userIdentities).set(patch).where(eq(userIdentities.id, id));
      },
    },

    members: {
      async find(tx, userId, opts) {
        const query = drizzleTx(tx)
          .select({ member: tenantMembers, user: users })
          .from(tenantMembers)
          .innerJoin(users, eq(users.id, tenantMembers.userId))
          .where(and(forTenant(tenantMembers, tx), eq(tenantMembers.userId, userId)))
          .limit(1);
        // `OF tenant_members`: join'li düz FOR UPDATE global `users` satırını da kilitlerdi (A7b, db-specialist)
        const [row] =
          opts?.lock === 'update' ? await query.for('update', { of: tenantMembers }) : await query;
        return row ? { ...toMembership(row.member), user: toUser(row.user) } : null;
      },
      // BL-52: PK (tenant_id, user_id) `= ANY($::uuid[])` (tek parametre — N bind'lik IN listesi N=5000'de 4× yavaş,
      // A7b ölçümü), users join'siz; ORDER BY → KS kilitleri id sırasıyla (LockRows ← Sort)
      async states(tx, userIds, opts) {
        if (userIds.length === 0) return [];
        const query = drizzleTx(tx)
          .select({
            userId: tenantMembers.userId,
            status: tenantMembers.status,
            isTenantAdmin: tenantMembers.isTenantAdmin,
            since: tenantMembers.createdAt,
            sinceExact: dbInstant(tenantMembers.createdAt),
          })
          .from(tenantMembers)
          .where(and(forTenant(tenantMembers, tx), anyUuid(tenantMembers.userId, userIds)))
          .orderBy(asc(tenantMembers.userId));
        return opts?.lock === 'key_share' ? await query.for('key share') : await query;
      },
      // PK (tenant_id, user_id) üzerinden `= ANY`; users_pkey join
      async findManyByUserIds(tx, userIds) {
        if (userIds.length === 0) return [];
        const rows = await drizzleTx(tx)
          .select({ member: tenantMembers, user: users })
          .from(tenantMembers)
          .innerJoin(users, eq(users.id, tenantMembers.userId))
          .where(and(forTenant(tenantMembers, tx), anyUuid(tenantMembers.userId, userIds)));
        return rows.map((row) => ({ ...toMembership(row.member), user: toUser(row.user) }));
      },
      insert: (tx, membership) =>
        translatePgErrors(
          async () => {
            // created_at = DB saati, ifade anı (A7b S2): uzlaştırma sınırı (`since`) aktör/grant satırlarıyla aynı saatten
            await drizzleTx(tx)
              .insert(tenantMembers)
              .values({ ...membership, createdAt: sql`clock_timestamp()` });
          },
          { unique: 'Kullanıcı zaten üye', foreignKey: 'Kullanıcı ya da tenant bulunamadı' },
        ),
      async update(tx, userId, patch) {
        const [row] = await drizzleTx(tx)
          .update(tenantMembers)
          .set(patch)
          .where(and(forTenant(tenantMembers, tx), eq(tenantMembers.userId, userId)))
          .returning();
        return row ? toMembership(row) : null;
      },
      async delete(tx, userId) {
        const rows = await drizzleTx(tx)
          .delete(tenantMembers)
          .where(and(forTenant(tenantMembers, tx), eq(tenantMembers.userId, userId)))
          .returning({ userId: tenantMembers.userId });
        return rows.length === 1;
      },
      // keyset (ADR-0007): PK (tenant_id, user_id) / tenant_members_by_status (tenant_id, status, user_id)
      async list(tx, params) {
        const conditions: Array<SQL | undefined> = [];
        if (params.status) conditions.push(eq(tenantMembers.status, params.status));
        if (params.kind) conditions.push(eq(users.kind, params.kind));
        if (params.q) {
          const pattern = likePattern(params.q);
          // davetli satırın gerçek adı aranmaz (BL-55): görünmeyen ad aramayla keşfedilmesin
          const byName = and(ne(tenantMembers.status, 'invited'), ilike(users.name, pattern));
          conditions.push(params.searchEmail ? or(byName, ilike(users.email, pattern)) : byName);
        }
        if (params.afterUserId) {
          conditions.push(gt(tenantMembers.userId, params.afterUserId));
          // Aynı sınır join sütununa da yazılır: planner eşitlik sınıfından `>` türetmez; merge join seçerse
          // users_pkey'i global baştan cursor'a kadar yürürdü (db-specialist ölçümü: 25k satır/460 buffer → ~51/15).
          conditions.push(gt(users.id, params.afterUserId));
        }
        const rows = await drizzleTx(tx)
          .select({ member: tenantMembers, user: users })
          .from(tenantMembers)
          .innerJoin(users, eq(users.id, tenantMembers.userId))
          .where(and(forTenant(tenantMembers, tx), ...conditions))
          .orderBy(asc(tenantMembers.userId))
          .limit(params.limit);
        return rows.map((row) => ({ ...toMembership(row.member), user: toUser(row.user) }));
      },
      async countOtherActiveAdmins(tx, excludeUserId) {
        const [row] = await drizzleTx(tx)
          .select({ count: sql<number>`count(*)::int` })
          .from(tenantMembers)
          .innerJoin(users, eq(users.id, tenantMembers.userId))
          .where(
            and(
              forTenant(tenantMembers, tx),
              eq(tenantMembers.status, 'active'),
              eq(tenantMembers.isTenantAdmin, true),
              eq(users.kind, 'user'),
              ne(tenantMembers.userId, excludeUserId),
            ),
          );
        return row?.count ?? 0;
      },
      async lockAdminGuard(tx) {
        // Anahtar GUC'tan değil tutamaktan (BL-72): `current_setting(…, true)` bağlam yokken NULL → strict fonksiyon
        // kilitsiz geçiyordu, havuzda önceden set edilmiş bağlantıda '' → tüm bağlamsız çağrılar aynı sahte kilidi
        // paylaşıyordu. Tutamaksız çağrı `drizzleTx()`'te TypeError. hashtext(uuid metni) eski anahtarla aynı.
        await drizzleTx(tx).execute(
          sql`SELECT pg_advisory_xact_lock(${ADMIN_GUARD_LOCK_KEY}, hashtext(${tx.tenantId}::text))`,
        );
      },
      async listActiveUserIds(tx) {
        const rows = await drizzleTx(tx)
          .select({ userId: tenantMembers.userId })
          .from(tenantMembers)
          .where(and(forTenant(tenantMembers, tx), eq(tenantMembers.status, 'active')))
          .orderBy(asc(tenantMembers.userId));
        return rows.map((r) => r.userId);
      },
    },

    groups: {
      async findById(tx, id, opts) {
        const query = drizzleTx(tx)
          .select()
          .from(groups)
          .where(and(forTenant(groups, tx), eq(groups.id, id)))
          .limit(1);
        const lock = opts?.lock;
        const [row] = lock
          ? await query.for(lock === 'update' ? 'update' : 'no key update')
          : await query;
        return row ? toGroup(row) : null;
      },
      async existingIds(tx, ids, opts) {
        if (ids.length === 0) return [];
        const query = drizzleTx(tx)
          .select({ id: groups.id })
          .from(groups)
          .where(and(forTenant(groups, tx), anyUuid(groups.id, ids)))
          .orderBy(asc(groups.id));
        const rows = opts?.lock === 'key_share' ? await query.for('key share') : await query;
        return rows.map((r) => r.id);
      },
      // keyset (ADR-0007): `(lower(name), id) > ($1, $2)` satır karşılaştırması; sıra `groups_name (tenant_id, lower(name))`.
      // `nameKey` = DB'nin lower(name)'i — cursor anahtarı WHERE ile aynı fonksiyondan (JS toLowerCase ≠ PG lower).
      // Üye sayısı yok (BL-53): satır başına `count(*)` alt sorgusu sayfayı Σ üye ile büyütüyordu (51 × 10k: 40,7 → 0,23 ms).
      async list(tx, params) {
        const rows = await drizzleTx(tx)
          .select({ group: groups, nameKey: sql<string>`lower(${groups.name})` })
          .from(groups)
          .where(
            and(
              forTenant(groups, tx),
              params.after
                ? sql`(lower(${groups.name}), ${groups.id}) > (${params.after.nameKey}, ${params.after.id}::uuid)`
                : undefined,
            ),
          )
          .orderBy(sql`lower(${groups.name})`, asc(groups.id))
          .limit(params.limit);
        return rows.map((row) => ({ ...toGroup(row.group), nameKey: row.nameKey }));
      },
      // tek sorgu: group_members ⋈ tenant_members ⋈ users (N+1 yok); PK (tenant_id, group_id, user_id) keyset
      async listMembers(tx, groupId, params) {
        const conditions = [eq(groupMembers.groupId, groupId)];
        if (params.afterUserId) {
          // üç tarama da cursor'dan başlasın (bkz. members.list notu): gm PK, tm PK, users PK
          conditions.push(gt(groupMembers.userId, params.afterUserId));
          conditions.push(gt(tenantMembers.userId, params.afterUserId));
          conditions.push(gt(users.id, params.afterUserId));
        }
        const rows = await drizzleTx(tx)
          .select({ member: tenantMembers, user: users })
          .from(groupMembers)
          .innerJoin(
            tenantMembers,
            and(
              eq(tenantMembers.tenantId, groupMembers.tenantId),
              eq(tenantMembers.userId, groupMembers.userId),
            ),
          )
          .innerJoin(users, eq(users.id, groupMembers.userId))
          .where(and(forTenant(groupMembers, tx), ...conditions))
          .orderBy(asc(groupMembers.userId))
          .limit(params.limit);
        return rows.map((row) => ({ ...toMembership(row.member), user: toUser(row.user) }));
      },
      async count(tx) {
        const [row] = await drizzleTx(tx)
          .select({ count: sql<number>`count(*)::int` })
          .from(groups)
          .where(forTenant(groups, tx));
        return row?.count ?? 0;
      },
      insert: (tx, group) =>
        translatePgErrors(
          async () => {
            await drizzleTx(tx).insert(groups).values(group);
          },
          { unique: 'Bu adda bir grup zaten var' },
        ),
      update: (tx, id, patch) =>
        translatePgErrors(
          async () => {
            const [row] = await drizzleTx(tx)
              .update(groups)
              .set(patch)
              .where(and(forTenant(groups, tx), eq(groups.id, id)))
              .returning();
            return row ? toGroup(row) : null;
          },
          { unique: 'Bu adda bir grup zaten var' },
        ),
      async delete(tx, id) {
        const rows = await drizzleTx(tx)
          .delete(groups)
          .where(and(forTenant(groups, tx), eq(groups.id, id)))
          .returning({ id: groups.id });
        return rows.length === 1;
      },
      // ORDER BY user_id: PK (tenant_id, group_id, user_id) sırası — LIMIT'li çağrıda (deleteGroup) erken durur
      async memberIds(tx, groupId, opts) {
        const query = drizzleTx(tx)
          .select({ userId: groupMembers.userId })
          .from(groupMembers)
          .where(and(forTenant(groupMembers, tx), eq(groupMembers.groupId, groupId)))
          .orderBy(asc(groupMembers.userId));
        const rows = opts?.limit !== undefined ? await query.limit(opts.limit) : await query;
        return rows.map((r) => r.userId);
      },
      async memberCount(tx, groupId) {
        const [row] = await drizzleTx(tx)
          .select({ count: sql<number>`count(*)::int` })
          .from(groupMembers)
          .where(and(forTenant(groupMembers, tx), eq(groupMembers.groupId, groupId)));
        return row?.count ?? 0;
      },
      async isMember(tx, groupId, userId) {
        const rows = await drizzleTx(tx)
          .select({ one: sql<number>`1` })
          .from(groupMembers)
          .where(
            and(
              forTenant(groupMembers, tx),
              eq(groupMembers.groupId, groupId),
              eq(groupMembers.userId, userId),
            ),
          )
          .limit(1);
        return rows.length === 1;
      },
      async groupIdsOf(tx, userId) {
        const rows = await drizzleTx(tx)
          .select({ groupId: groupMembers.groupId })
          .from(groupMembers)
          .where(and(forTenant(groupMembers, tx), eq(groupMembers.userId, userId)))
          .orderBy(asc(groupMembers.groupId));
        return rows.map((r) => r.groupId);
      },
      addMembers: (tx, groupId, userIds, addedBy, at) =>
        translatePgErrors(
          async () => {
            if (userIds.length === 0) return;
            // grup tekrar okunmaz (A7b, E4d: silinmiş grupta sessiz dönüş + sahte event): bileşik FK karar verir
            await drizzleTx(tx)
              .insert(groupMembers)
              .values(
                userIds.map((userId) => ({
                  tenantId: tx.tenantId,
                  groupId,
                  userId,
                  addedBy,
                  createdAt: at,
                })),
              );
          },
          {
            unique: 'Kullanıcı zaten grupta',
            foreignKey: 'Kullanıcı tenant üyesi değil',
            foreignKeyNotFound: { [schema.GROUP_MEMBERS_GROUP_FK]: 'Group not found' },
          },
        ),
      async removeMembers(tx, groupId, userIds) {
        if (userIds.length === 0) return;
        await drizzleTx(tx)
          .delete(groupMembers)
          .where(
            and(
              forTenant(groupMembers, tx),
              eq(groupMembers.groupId, groupId),
              anyUuid(groupMembers.userId, userIds),
            ),
          );
      },
    },

    sessions: {
      insert: (tx, session) =>
        translatePgErrors(
          async () => {
            await drizzleTx(tx).insert(sessions).values(session);
          },
          { foreignKey: 'Üyelik bulunamadı' },
        ),
      async findForAuth(tx, secretHash) {
        const [row] = await drizzleTx(tx)
          .select({ session: sessions, ...authLookupColumns })
          .from(sessions)
          .innerJoin(
            tenantMembers,
            and(
              eq(tenantMembers.tenantId, sessions.tenantId),
              eq(tenantMembers.userId, sessions.userId),
            ),
          )
          .innerJoin(users, eq(users.id, sessions.userId))
          .innerJoin(tenants, eq(tenants.id, sessions.tenantId))
          .where(and(forTenant(sessions, tx), eq(sessions.secretHash, secretHash)))
          .limit(1);
        return row ? { session: toSession(row.session), lookup: toLookup(row) } : null;
      },
      async findById(tx, id) {
        const [row] = await drizzleTx(tx)
          .select()
          .from(sessions)
          .where(and(forTenant(sessions, tx), eq(sessions.id, id)))
          .limit(1);
        return row ? toSession(row) : null;
      },
      async touch(tx, id, lastSeenAt, ifOlderThan) {
        await drizzleTx(tx)
          .update(sessions)
          .set({ lastSeenAt })
          .where(
            and(forTenant(sessions, tx), eq(sessions.id, id), lt(sessions.lastSeenAt, ifOlderThan)),
          );
      },
      async revoke(tx, id, reason, at) {
        const rows = await drizzleTx(tx)
          .update(sessions)
          .set({ revokedAt: at, revokeReason: reason })
          .where(and(forTenant(sessions, tx), eq(sessions.id, id), isNull(sessions.revokedAt)))
          .returning({ id: sessions.id });
        return rows.length === 1;
      },
      async revokeAllForUser(tx, userId, reason, at, exceptId) {
        const rows = await drizzleTx(tx)
          .update(sessions)
          .set({ revokedAt: at, revokeReason: reason })
          .where(
            and(
              forTenant(sessions, tx),
              eq(sessions.userId, userId),
              isNull(sessions.revokedAt),
              ne(sessions.id, exceptId),
            ),
          )
          .returning({ id: sessions.id });
        return rows.map((r) => r.id);
      },
      async listUnrevokedForUser(tx, userId, now) {
        const rows = await drizzleTx(tx)
          .select()
          .from(sessions)
          .where(
            and(
              forTenant(sessions, tx),
              eq(sessions.userId, userId),
              isNull(sessions.revokedAt),
              gt(sessions.expiresAt, now),
            ),
          )
          .orderBy(desc(sessions.lastSeenAt));
        return rows.map(toSession);
      },
      async purgeBatch(tx, before, limit) {
        assertPurgeBatchSize(limit);
        // İki AYRI ifade: tek `OR` sorgusu iptal dalında index kullanamıyordu (BL-49). `ctid IN (… LIMIT n)`
        // ifade başına işi ve WAL'i sınırlar (`statement_timeout` koruması); sayım sürücünün rowCount'undan
        // gelir (`returning` ile id taşınmaz). Dallar çakışsa bile satır bir kez silinir/sayılır.
        const branches = [
          sql`${lt(sessions.expiresAt, before)}`,
          sql`(${sessions.revokedAt} IS NOT NULL AND ${lt(sessions.revokedAt, before)})`,
        ];
        let deleted = 0;
        let done = true;
        for (const branch of branches) {
          const result = await drizzleTx(tx).execute(
            sql`DELETE FROM ${sessions} WHERE ctid IN (
                  SELECT ctid FROM ${sessions} WHERE ${forTenant(sessions, tx)} AND ${branch}
                  LIMIT ${limit})`,
          );
          const count = rowCountOf(result);
          deleted += count;
          // limit doldu → bu dalda daha fazlası olabilir; çağıran bir tur daha döner
          if (count >= limit) done = false;
        }
        return { deleted, done };
      },
    },

    apiTokens: {
      insert: (tx, token) =>
        translatePgErrors(
          async () => {
            await drizzleTx(tx).insert(apiTokens).values(token);
          },
          { foreignKey: 'Üyelik bulunamadı' },
        ),
      async findForAuth(tx, secretHash) {
        const [row] = await drizzleTx(tx)
          .select({ token: apiTokens, ...authLookupColumns })
          .from(apiTokens)
          .innerJoin(
            tenantMembers,
            and(
              eq(tenantMembers.tenantId, apiTokens.tenantId),
              eq(tenantMembers.userId, apiTokens.userId),
            ),
          )
          .innerJoin(users, eq(users.id, apiTokens.userId))
          .innerJoin(tenants, eq(tenants.id, apiTokens.tenantId))
          .where(and(forTenant(apiTokens, tx), eq(apiTokens.secretHash, secretHash)))
          .limit(1);
        return row ? { token: toApiToken(row.token), lookup: toLookup(row) } : null;
      },
      async findById(tx, id) {
        const [row] = await drizzleTx(tx)
          .select()
          .from(apiTokens)
          .where(and(forTenant(apiTokens, tx), eq(apiTokens.id, id)))
          .limit(1);
        return row ? toApiToken(row) : null;
      },
      async touch(tx, id, lastUsedAt, ifOlderThan) {
        await drizzleTx(tx)
          .update(apiTokens)
          .set({ lastUsedAt })
          .where(
            and(
              forTenant(apiTokens, tx),
              eq(apiTokens.id, id),
              or(isNull(apiTokens.lastUsedAt), lt(apiTokens.lastUsedAt, ifOlderThan)),
            ),
          );
      },
      async revoke(tx, id, at) {
        const [row] = await drizzleTx(tx)
          .update(apiTokens)
          .set({ revokedAt: at })
          .where(and(forTenant(apiTokens, tx), eq(apiTokens.id, id), isNull(apiTokens.revokedAt)))
          .returning();
        return row ? toApiToken(row) : null;
      },
      async listForUser(tx, userId) {
        // yalnızca aktif token'lar: iptal edilenler hiç silinmediği için süzgeçsiz liste sınırsız büyüyordu ve
        // `api_tokens_by_user` partial index'i kullanılamıyordu (BL-48; ölçüm 515 → 4 buffer)
        const rows = await drizzleTx(tx)
          .select()
          .from(apiTokens)
          .where(
            and(
              forTenant(apiTokens, tx),
              eq(apiTokens.userId, userId),
              isNull(apiTokens.revokedAt),
            ),
          )
          .orderBy(desc(apiTokens.createdAt));
        return rows.map(toApiToken);
      },
      async countActiveForUser(tx, userId, now) {
        const [row] = await drizzleTx(tx)
          .select({ count: sql<number>`count(*)::int` })
          .from(apiTokens)
          .where(
            and(
              forTenant(apiTokens, tx),
              eq(apiTokens.userId, userId),
              isNull(apiTokens.revokedAt),
              or(isNull(apiTokens.expiresAt), gt(apiTokens.expiresAt, now)),
            ),
          );
        return row?.count ?? 0;
      },
      async lockCapacity(tx, userId) {
        // `lockAdminGuard` ile aynı biçim: tenant tutamaktan (BL-72); ikinci int (tenant, kullanıcı) çiftinin hash'i —
        // çakışan hash yalnızca iki kullanıcının üretimini sıraya sokar, doğruluğu bozmaz. `::uuid::text` kanonik
        // küçük harf (BL-191): aynı kullanıcının harf varyantları aynı kilidi almalı (çağıran da DB'deki id'yi verir)
        await drizzleTx(tx).execute(
          sql`SELECT pg_advisory_xact_lock(${API_TOKEN_CAPACITY_LOCK_KEY}, hashtext(${tx.tenantId}::uuid::text || ':' || ${userId}::uuid::text))`,
        );
      },
    },
  };
}
