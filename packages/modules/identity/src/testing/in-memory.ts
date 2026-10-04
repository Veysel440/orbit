import { randomBytes } from 'node:crypto';

import { ConflictError, NotFoundError, ValidationError } from '@orbit/core';
import type { DbConnection, GlobalExecutor, TenantRef, TenantTx } from '@orbit/db';
import { dbInstantOf, tenantTxStub, withCanonicalUuidArgs } from '@orbit/db/testing';

import type {
  ApiTokenRecord,
  IdentityLink,
  IdentityRepository,
  MembershipState,
  MemberWithUser,
  SessionRecord,
} from '../application/ports.js';
import { assertPurgeBatchSize } from '../domain/session.js';
import type { Group } from '../domain/group.js';
import type { Membership } from '../domain/membership.js';
import type { Tenant } from '../domain/tenant.js';
import type { User } from '../domain/user.js';

/**
 * Unit testler için DB'siz sahteler (CLAUDE.md: "repository'yi in-memory fake ile değiştir").
 * `tx` yerine `tenantTxStub()` tutamağı geçer (içinde Drizzle tx yok); fake repository tenant kapsamını
 * `tx.tenantId`'den uygular.
 * Integration testler gerçek Postgres kullanır (`@orbit/db/testing`).
 */

function tenantOf(tx: GlobalExecutor): string {
  const id = (tx as Partial<TenantTx>).tenantId;
  if (!id)
    throw new TypeError('in-memory repository: tenant tx bekleniyordu (db.tenant içinde çağır)');
  return id;
}

export interface InMemoryIdentityStore {
  tenants: Map<string, Tenant>;
  users: Map<string, User>;
  links: Map<string, IdentityLink>;
  /** key: `${tenantId}:${userId}` */
  members: Map<string, Membership>;
  groups: Map<string, Group>;
  /** key: `${tenantId}:${groupId}:${userId}` */
  groupMembers: Map<string, { tenantId: string; groupId: string; userId: string }>;
  sessions: Map<string, SessionRecord>;
  apiTokens: Map<string, ApiTokenRecord>;
  /** Advisory lock çağrıları (test: sıralama doğrulaması). */
  adminGuardLocks: string[];
  /** Token kapasite kilidi çağrıları (BG-21; test: sayımdan önce, sahibin kilidi). */
  apiTokenCapacityLocks: Array<{ tenantId: string; userId: string }>;
}

export function createInMemoryStore(): InMemoryIdentityStore {
  return {
    tenants: new Map(),
    users: new Map(),
    links: new Map(),
    members: new Map(),
    groups: new Map(),
    groupMembers: new Map(),
    sessions: new Map(),
    apiTokens: new Map(),
    adminGuardLocks: [],
    apiTokenCapacityLocks: [],
  };
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

/** Kod birimi sırası (`<`); `localeCompare` değil — keyset süzgeci ile sıralama aynı karşılaştırmayı kullanmalı. */
function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Sözlük (lexicographic) tuple karşılaştırması: PG `(a, b) > (x, y)` satır karşılaştırmasının karşılığı. */
function compareTuples(a: readonly string[], b: readonly string[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
    const c = compareStrings(a[i]!, b[i]!);
    if (c !== 0) return c;
  }
  return a.length - b.length;
}

/**
 * sessions / api_tokens yazım kısıtları (Drizzle ile aynı sözleşme, BL-47): FK (tenant_id, user_id) →
 * tenant_members (23503 → ValidationError); `(tenant_id, secret_hash)` tekil (23505 → ConflictError).
 */
function assertCredentialInsert(
  store: InMemoryIdentityStore,
  tenantId: string,
  row: { userId: string; secretHash: string },
  existing: Iterable<{ tenantId: string; secretHash: string }>,
): void {
  if (!store.members.has(`${tenantId}:${row.userId}`)) {
    throw new ValidationError('Üyelik bulunamadı');
  }
  for (const other of existing) {
    if (other.tenantId === tenantId && other.secretHash === row.secretHash) {
      throw new ConflictError('Kayıt zaten var');
    }
  }
}

/** PG `uuid` semantiği: BÜYÜK harfli id argümanları küçük harfe çevrilir (BG-37; `withCanonicalUuidArgs`). */
export function createInMemoryIdentityRepository(store: InMemoryIdentityStore): IdentityRepository {
  // `findLink(exec, issuer, subject)`, `findBySlug(exec, slug)`: `text` sütunları — PG'de harf duyarlı (BL-196)
  return withCanonicalUuidArgs(buildInMemoryIdentityRepository(store), {
    verbatimArgs: ['users.findLink', 'tenants.findBySlug'],
  });
}

function buildInMemoryIdentityRepository(store: InMemoryIdentityStore): IdentityRepository {
  const lookupFor = (tenantId: string, userId: string) => {
    const member = store.members.get(`${tenantId}:${userId}`);
    const user = store.users.get(userId);
    const tenant = store.tenants.get(tenantId);
    if (!member || !user || !tenant) return null;
    return {
      membership: { status: member.status, isTenantAdmin: member.isTenantAdmin },
      user: { kind: user.kind },
      tenant: { slug: tenant.slug, deletedAt: tenant.deletedAt },
    };
  };

  return {
    tenants: {
      async findBySlug(_exec, slug) {
        return clone([...store.tenants.values()].find((t) => t.slug === slug) ?? null);
      },
      async findById(_exec, id) {
        return clone(store.tenants.get(id) ?? null);
      },
      async listActive() {
        return [...store.tenants.values()]
          .filter((t) => t.deletedAt === null)
          .map((t) => ({ id: t.id, slug: t.slug }));
      },
      async insert(_tx, tenant) {
        if ([...store.tenants.values()].some((t) => t.slug === tenant.slug)) {
          throw new ConflictError('Tenant slug zaten kullanımda');
        }
        store.tenants.set(tenant.id, clone(tenant));
      },
      async update(tx, id, patch) {
        const current = store.tenants.get(id);
        // gerçek repository ile aynı: yalnızca tutamağın kendi tenant satırı
        if (!current || id !== tenantOf(tx)) return null;
        const next = { ...current, ...patch };
        store.tenants.set(id, next);
        return clone(next);
      },
    },
    users: {
      async findById(_exec, id) {
        return clone(store.users.get(id) ?? null);
      },
      async findByEmail(_exec, email) {
        const lower = email.toLowerCase();
        return clone([...store.users.values()].find((u) => u.email === lower) ?? null);
      },
      async insert(_tx, user) {
        if (user.email && [...store.users.values()].some((u) => u.email === user.email)) {
          throw new ConflictError('Bu e-posta adresi zaten kayıtlı');
        }
        store.users.set(user.id, clone(user));
      },
      async update(_tx, id, patch) {
        const current = store.users.get(id);
        if (!current) return null;
        if (
          patch.email &&
          [...store.users.values()].some((u) => u.id !== id && u.email === patch.email)
        ) {
          throw new ConflictError('Bu e-posta adresi zaten kayıtlı');
        }
        const next = { ...current, ...patch };
        store.users.set(id, next);
        return clone(next);
      },
      async findLink(_exec, issuer, subject) {
        return clone(
          [...store.links.values()].find((l) => l.issuer === issuer && l.subject === subject) ??
            null,
        );
      },
      async insertLink(_tx, link) {
        if (
          [...store.links.values()].some(
            (l) => l.issuer === link.issuer && l.subject === link.subject,
          )
        ) {
          throw new ConflictError('Bu kimlik zaten bağlı');
        }
        store.links.set(link.id, clone(link));
      },
      async touchLink(_tx, id, patch) {
        const current = store.links.get(id);
        if (current) store.links.set(id, { ...current, ...patch });
      },
    },
    members: {
      async find(tx, userId) {
        const member = store.members.get(`${tenantOf(tx)}:${userId}`);
        const user = member ? store.users.get(userId) : undefined;
        return member && user ? clone({ ...member, user }) : null;
      },
      async states(tx, userIds) {
        const tenantId = tenantOf(tx);
        return [...new Set(userIds)].sort(compareStrings).flatMap((userId): MembershipState[] => {
          const m = store.members.get(`${tenantId}:${userId}`);
          return m
            ? [
                {
                  userId: m.userId,
                  status: m.status,
                  isTenantAdmin: m.isTenantAdmin,
                  since: new Date(m.createdAt),
                  sinceExact: dbInstantOf(m.createdAt),
                },
              ]
            : [];
        });
      },
      async findManyByUserIds(tx, userIds) {
        const tenantId = tenantOf(tx);
        return [...new Set(userIds)].flatMap((userId) => {
          const member = store.members.get(`${tenantId}:${userId}`);
          const user = member ? store.users.get(userId) : undefined;
          return member && user ? [clone({ ...member, user })] : [];
        });
      },
      async insert(tx, membership) {
        const key = `${tenantOf(tx)}:${membership.userId}`;
        if (store.members.has(key)) throw new ConflictError('Kullanıcı zaten üye');
        // FK (tenant_id → tenants, user_id → users) — Drizzle 23503 → ValidationError (BL-47)
        if (!store.tenants.has(membership.tenantId) || !store.users.has(membership.userId)) {
          throw new ValidationError('Kullanıcı ya da tenant bulunamadı');
        }
        // Drizzle `created_at` = DB saati; sahte: komutun damgası (`updatedAt` — yeni üyelikte aynı an)
        store.members.set(key, clone({ ...membership, createdAt: membership.updatedAt }));
      },
      async update(tx, userId, patch) {
        const key = `${tenantOf(tx)}:${userId}`;
        const current = store.members.get(key);
        if (!current) return null;
        const next = { ...current, ...patch };
        store.members.set(key, next);
        return clone(next);
      },
      async delete(tx, userId) {
        const tenantId = tenantOf(tx);
        const key = `${tenantId}:${userId}`;
        if (!store.members.has(key)) return false;
        store.members.delete(key);
        // CASCADE simülasyonu
        for (const [k, gm] of store.groupMembers) {
          if (gm.tenantId === tenantId && gm.userId === userId) store.groupMembers.delete(k);
        }
        for (const [k, s] of store.sessions) {
          if (s.tenantId === tenantId && s.userId === userId) store.sessions.delete(k);
        }
        for (const [k, t] of store.apiTokens) {
          if (t.tenantId === tenantId && t.userId === userId) store.apiTokens.delete(k);
        }
        return true;
      },
      async list(tx, params) {
        const tenantId = tenantOf(tx);
        const q = params.q?.toLowerCase();
        const rows: MemberWithUser[] = [...store.members.values()]
          .filter((m) => m.tenantId === tenantId)
          .filter((m) => (params.status ? m.status === params.status : true))
          .filter((m) => (params.afterUserId ? m.userId > params.afterUserId : true))
          .map((m) => ({ ...m, user: store.users.get(m.userId)! }))
          .filter((m) => (params.kind ? m.user.kind === params.kind : true))
          .filter((m) =>
            q
              ? (m.status !== 'invited' && m.user.name.toLowerCase().includes(q)) ||
                (params.searchEmail === true && (m.user.email ?? '').toLowerCase().includes(q))
              : true,
          )
          .sort((a, b) => compareStrings(a.userId, b.userId))
          .slice(0, params.limit);
        return clone(rows);
      },
      async countOtherActiveAdmins(tx, excludeUserId) {
        const tenantId = tenantOf(tx);
        return [...store.members.values()].filter(
          (m) =>
            m.tenantId === tenantId &&
            m.userId !== excludeUserId &&
            m.status === 'active' &&
            m.isTenantAdmin &&
            store.users.get(m.userId)?.kind === 'user',
        ).length;
      },
      async lockAdminGuard(tx) {
        store.adminGuardLocks.push(tenantOf(tx));
      },
      async listActiveUserIds(tx) {
        const tenantId = tenantOf(tx);
        return [...store.members.values()]
          .filter((m) => m.tenantId === tenantId && m.status === 'active')
          .map((m) => m.userId)
          .sort();
      },
    },
    groups: {
      async findById(tx, id) {
        const group = store.groups.get(id);
        return group && group.tenantId === tenantOf(tx) ? clone(group) : null;
      },
      async existingIds(tx, ids) {
        const tenantId = tenantOf(tx);
        return [...new Set(ids)]
          .filter((id) => store.groups.get(id)?.tenantId === tenantId)
          .sort(compareStrings);
      },
      // keyset: (nameKey, id) tuple sırası ve süzgeci — Drizzle repo ile aynı semantik (kod birimi sırası)
      async list(tx, params) {
        const tenantId = tenantOf(tx);
        const after = params.after;
        return [...store.groups.values()]
          .filter((g) => g.tenantId === tenantId)
          .map((g) => ({ ...clone(g), nameKey: g.name.toLowerCase() }))
          .filter((g) =>
            after ? compareTuples([g.nameKey, g.id], [after.nameKey, after.id]) > 0 : true,
          )
          .sort((a, b) => compareTuples([a.nameKey, a.id], [b.nameKey, b.id]))
          .slice(0, params.limit);
      },
      async listMembers(tx, groupId, params) {
        const tenantId = tenantOf(tx);
        const rows: MemberWithUser[] = [...store.groupMembers.values()]
          .filter((gm) => gm.tenantId === tenantId && gm.groupId === groupId)
          .filter((gm) => (params.afterUserId ? gm.userId > params.afterUserId : true))
          .flatMap((gm) => {
            const member = store.members.get(`${tenantId}:${gm.userId}`);
            const user = store.users.get(gm.userId);
            return member && user ? [{ ...member, user }] : [];
          })
          .sort((a, b) => compareStrings(a.userId, b.userId))
          .slice(0, params.limit);
        return clone(rows);
      },
      async count(tx) {
        const tenantId = tenantOf(tx);
        return [...store.groups.values()].filter((g) => g.tenantId === tenantId).length;
      },
      async insert(tx, group) {
        const tenantId = tenantOf(tx);
        if (
          [...store.groups.values()].some(
            (g) => g.tenantId === tenantId && g.name.toLowerCase() === group.name.toLowerCase(),
          )
        ) {
          throw new ConflictError('Bu adda bir grup zaten var');
        }
        store.groups.set(group.id, clone(group));
      },
      async update(tx, id, patch) {
        const current = store.groups.get(id);
        if (!current || current.tenantId !== tenantOf(tx)) return null;
        const next = { ...current, ...patch };
        // groups_name (tenant_id, lower(name)) — Drizzle 23505 → ConflictError (BL-47)
        const taken = [...store.groups.values()].some(
          (g) =>
            g.id !== id &&
            g.tenantId === current.tenantId &&
            g.name.toLowerCase() === next.name.toLowerCase(),
        );
        if (taken) throw new ConflictError('Bu adda bir grup zaten var');
        store.groups.set(id, next);
        return clone(next);
      },
      async delete(tx, id) {
        const current = store.groups.get(id);
        if (!current || current.tenantId !== tenantOf(tx)) return false;
        store.groups.delete(id);
        for (const [k, gm] of store.groupMembers)
          if (gm.groupId === id) store.groupMembers.delete(k);
        return true;
      },
      async memberIds(tx, groupId, opts) {
        const tenantId = tenantOf(tx);
        const ids = [...store.groupMembers.values()]
          .filter((gm) => gm.tenantId === tenantId && gm.groupId === groupId)
          .map((gm) => gm.userId)
          .sort(compareStrings);
        return opts?.limit !== undefined ? ids.slice(0, opts.limit) : ids;
      },
      async memberCount(tx, groupId) {
        const tenantId = tenantOf(tx);
        return [...store.groupMembers.values()].filter(
          (gm) => gm.tenantId === tenantId && gm.groupId === groupId,
        ).length;
      },
      async isMember(tx, groupId, userId) {
        return store.groupMembers.has(`${tenantOf(tx)}:${groupId}:${userId}`);
      },
      async groupIdsOf(tx, userId) {
        const tenantId = tenantOf(tx);
        return [...store.groupMembers.values()]
          .filter((gm) => gm.tenantId === tenantId && gm.userId === userId)
          .map((gm) => gm.groupId)
          .sort();
      },
      async addMembers(tx, groupId, userIds) {
        const tenantId = tenantOf(tx);
        const group = store.groups.get(groupId);
        if (userIds.length === 0) return;
        // Drizzle: bileşik FK (tenant_id, group_id) 23503 → NotFoundError (grup yok ya da başka tenant'ın, A7b)
        if (!group || group.tenantId !== tenantId) throw new NotFoundError('Group not found');
        // Drizzle tek çok-satırlı INSERT: önce hepsi doğrulanır (atomik), sonra yazılır (BL-47)
        for (const userId of userIds) {
          if (!store.members.has(`${tenantId}:${userId}`)) {
            throw new ValidationError('Kullanıcı tenant üyesi değil'); // FK 23503 → 422
          }
          if (store.groupMembers.has(`${tenantId}:${groupId}:${userId}`)) {
            throw new ConflictError('Kullanıcı zaten grupta'); // PK 23505 → 409
          }
        }
        for (const userId of userIds) {
          store.groupMembers.set(`${tenantId}:${groupId}:${userId}`, { tenantId, groupId, userId });
        }
      },
      async removeMembers(tx, groupId, userIds) {
        const tenantId = tenantOf(tx);
        for (const userId of userIds) store.groupMembers.delete(`${tenantId}:${groupId}:${userId}`);
      },
    },
    sessions: {
      async insert(tx, session) {
        assertCredentialInsert(store, tenantOf(tx), session, store.sessions.values());
        store.sessions.set(session.id, clone(session));
      },
      async findForAuth(tx, secretHash) {
        const tenantId = tenantOf(tx);
        const session = [...store.sessions.values()].find(
          (s) => s.tenantId === tenantId && s.secretHash === secretHash,
        );
        if (!session) return null;
        const lookup = lookupFor(tenantId, session.userId);
        return lookup ? { session: clone(session), lookup } : null;
      },
      async findById(tx, id) {
        const session = store.sessions.get(id);
        return session && session.tenantId === tenantOf(tx) ? clone(session) : null;
      },
      async touch(tx, id, lastSeenAt, ifOlderThan) {
        const session = store.sessions.get(id);
        if (session && session.tenantId === tenantOf(tx) && session.lastSeenAt < ifOlderThan) {
          store.sessions.set(id, { ...session, lastSeenAt });
        }
      },
      async revoke(tx, id, reason, at) {
        const session = store.sessions.get(id);
        if (!session || session.tenantId !== tenantOf(tx) || session.revokedAt !== null)
          return false;
        store.sessions.set(id, { ...session, revokedAt: at, revokeReason: reason });
        return true;
      },
      async revokeAllForUser(tx, userId, reason, at, exceptId) {
        const tenantId = tenantOf(tx);
        const ids: string[] = [];
        for (const [id, s] of store.sessions) {
          if (
            s.tenantId === tenantId &&
            s.userId === userId &&
            s.revokedAt === null &&
            id !== exceptId
          ) {
            store.sessions.set(id, { ...s, revokedAt: at, revokeReason: reason });
            ids.push(id);
          }
        }
        return ids;
      },
      async listUnrevokedForUser(tx, userId, now) {
        const tenantId = tenantOf(tx);
        return clone(
          [...store.sessions.values()].filter(
            (s) =>
              s.tenantId === tenantId &&
              s.userId === userId &&
              s.revokedAt === null &&
              s.expiresAt > now,
          ),
        );
      },
      // Drizzle ile aynı sözleşme (BL-47): iki dal, dal başına en çok `limit` satır, `done` = iki dalda da
      // limit dolmadı. Bellekte batch'lemenin maliyeti yok ama davranış birebir aynı olmalı.
      async purgeBatch(tx, before, limit) {
        assertPurgeBatchSize(limit);
        const tenantId = tenantOf(tx);
        const mine = (s: SessionRecord) => s.tenantId === tenantId;
        const branches = [
          (s: SessionRecord) => s.expiresAt < before,
          (s: SessionRecord) => s.revokedAt !== null && s.revokedAt < before,
        ];
        let deleted = 0;
        let done = true;
        for (const matches of branches) {
          const ids = [...store.sessions.values()]
            .filter((s) => mine(s) && matches(s))
            .slice(0, limit)
            .map((s) => s.id);
          for (const id of ids) store.sessions.delete(id);
          deleted += ids.length;
          if (ids.length >= limit) done = false;
        }
        return { deleted, done };
      },
    },
    apiTokens: {
      async insert(tx, token) {
        assertCredentialInsert(store, tenantOf(tx), token, store.apiTokens.values());
        store.apiTokens.set(token.id, clone(token));
      },
      async findForAuth(tx, secretHash) {
        const tenantId = tenantOf(tx);
        const token = [...store.apiTokens.values()].find(
          (t) => t.tenantId === tenantId && t.secretHash === secretHash,
        );
        if (!token) return null;
        const lookup = lookupFor(tenantId, token.userId);
        return lookup ? { token: clone(token), lookup } : null;
      },
      async findById(tx, id) {
        const token = store.apiTokens.get(id);
        return token && token.tenantId === tenantOf(tx) ? clone(token) : null;
      },
      async touch(tx, id, lastUsedAt, ifOlderThan) {
        const token = store.apiTokens.get(id);
        if (
          token &&
          token.tenantId === tenantOf(tx) &&
          (token.lastUsedAt === null || token.lastUsedAt < ifOlderThan)
        ) {
          store.apiTokens.set(id, { ...token, lastUsedAt });
        }
      },
      async revoke(tx, id, at) {
        const token = store.apiTokens.get(id);
        if (!token || token.tenantId !== tenantOf(tx) || token.revokedAt !== null) return null;
        const next = { ...token, revokedAt: at };
        store.apiTokens.set(id, next);
        return clone(next);
      },
      async listForUser(tx, userId) {
        const tenantId = tenantOf(tx);
        // Drizzle ile aynı sözleşme: yalnızca aktif token'lar (BL-48)
        return clone(
          [...store.apiTokens.values()]
            .filter((t) => t.tenantId === tenantId && t.userId === userId && t.revokedAt === null)
            .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()),
        );
      },
      async countActiveForUser(tx, userId, now) {
        const tenantId = tenantOf(tx);
        return [...store.apiTokens.values()].filter(
          (t) =>
            t.tenantId === tenantId &&
            t.userId === userId &&
            t.revokedAt === null &&
            (t.expiresAt === null || t.expiresAt > now),
        ).length;
      },
      async lockCapacity(tx, userId) {
        store.apiTokenCapacityLocks.push({ tenantId: tenantOf(tx), userId });
      },
    },
  };
}

/** `db.tenant()` sahtesi: callback'e `tenantTxStub()` verir; `db.db` bağlamsız executor yerine boş nesne. */
export function createInMemoryDb(): DbConnection {
  return {
    db: {} as DbConnection['db'],
    sql: {} as DbConnection['sql'],
    tenant: async <T>(ref: TenantRef, fn: (tx: TenantTx) => Promise<T>) => {
      const tenantId = typeof ref === 'string' ? ref : ref.tenantId;
      return fn(tenantTxStub(tenantId));
    },
    close: async () => undefined,
  };
}

export function fakeTx(tenantId: string): TenantTx {
  return tenantTxStub(tenantId);
}

/** Global okuma için boş executor: yalnızca fake repository'ye verilir (gerçek repository'de "select is not a function"). */
export const noopExecutor = {} as GlobalExecutor;

export function randomHex(bytes = 8): string {
  return randomBytes(bytes).toString('hex');
}
