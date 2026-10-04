import { ConflictError, NotFoundError, ValidationError } from '@orbit/core';
import type { MembershipStatus, RoleActor } from '@orbit/contracts';
import { tenantOfHandle, type DbConnection, type TenantRef, type TenantTx } from '@orbit/db';
import { dbInstantOf, tenantTxStub, withCanonicalUuidArgs } from '@orbit/db/testing';

import type { AuthzCtx } from '../application/context.js';
import type {
  AuthzRepository,
  CreatedBefore,
  IdentityReadPort,
  MembershipView,
  NewGrant,
  ProjectRef,
  ProjectsReadPort,
} from '../application/ports.js';
import type { EffectiveRule } from '../domain/effective.js';
import type { ProjectRole } from '../domain/role.js';
import { grantKey, type Grant, type PermissionScheme } from '../domain/scheme.js';

/**
 * Unit testler için DB'siz/Redis'siz sahteler (CLAUDE.md: "repository'yi in-memory fake ile değiştir").
 * `tx` yerine `tenantTxStub()` tutamağı; tenant kapsamı `tx.tenantId`'den uygulanır. Benzersizlik/FK
 * kuralları gerçek şemayla aynı hatalara (Conflict/Validation) eşlenir ki uygulama katmanı aynı yolu görsün.
 */

export function tenantOf(tx: TenantTx): string {
  const id = (tx as Partial<TenantTx>).tenantId;
  if (!id) throw new TypeError('in-memory: tenant tx bekleniyordu (db.tenant içinde çağır)');
  return id;
}

/**
 * Tutamağın tenant'ı — stub (unit) ve gerçek `db.tenant()` tutamağı (integration'da port sahteleri) ikisi de
 * `tenantId` taşır (BL-11).
 */
export async function resolveTenant(tx: TenantTx): Promise<string> {
  return tenantOf(tx);
}

export function fakeTx(tenantId: string): TenantTx {
  return tenantTxStub(tenantId);
}

export function createInMemoryDb(): DbConnection {
  return {
    db: {} as DbConnection['db'],
    sql: {} as DbConnection['sql'],
    tenant: async <T>(ref: TenantRef, fn: (tx: TenantTx) => Promise<T>) =>
      fn(fakeTx(typeof ref === 'string' ? ref : ref.tenantId)),
    close: async () => undefined,
  };
}

// ---------- identity / projects port sahteleri ----------

export interface FakeIdentityState {
  /** key `${tenantId}:${userId}`; `since` yoksa `new Date(0)` (üyelik başlangıcı — uzlaştırma sınırı) */
  members: Map<string, { status: MembershipStatus; isTenantAdmin: boolean; since?: Date }>;
  /** key `${tenantId}:${groupId}` → userIds */
  groups: Map<string, Set<string>>;
  calls: {
    getMembership: number;
    getGroupIdsOf: number;
    getMemberships: number;
    groupsExist: number;
  };
  /** Toplu çağrılar ve kilit kipleri (A7b: kanonik sıra grup → üye; girdi sırası korunur). */
  lockCalls: Array<{
    method: 'getMemberships' | 'groupsExist';
    ids: string[];
    lock?: 'key_share';
  }>;
}

export function createFakeIdentityState(): FakeIdentityState {
  return {
    members: new Map(),
    groups: new Map(),
    calls: { getMembership: 0, getGroupIdsOf: 0, getMemberships: 0, groupsExist: 0 },
    lockCalls: [],
  };
}

export function createFakeIdentityPort(state: FakeIdentityState): IdentityReadPort {
  const view = (
    member: { status: MembershipStatus; isTenantAdmin: boolean; since?: Date } | undefined,
  ): MembershipView | null => {
    if (!member) return null;
    const since = member.since ?? new Date(0);
    return {
      status: member.status,
      isTenantAdmin: member.isTenantAdmin,
      since,
      sinceExact: dbInstantOf(since),
    };
  };
  return {
    async getMembership(tx, userId) {
      state.calls.getMembership += 1;
      return view(state.members.get(`${await resolveTenant(tx)}:${userId.toLowerCase()}`));
    },
    async getMemberships(tx, userIds, opts) {
      state.calls.getMemberships += 1;
      state.lockCalls.push({
        method: 'getMemberships',
        ids: [...userIds],
        ...(opts?.lock ? { lock: opts.lock } : {}),
      });
      const t = await resolveTenant(tx);
      const out = new Map<string, MembershipView>();
      for (const raw of userIds) {
        const id = raw.toLowerCase();
        const found = view(state.members.get(`${t}:${id}`));
        if (found) out.set(id, found);
      }
      return out;
    },
    async groupsExist(tx, groupIds, opts) {
      state.calls.groupsExist += 1;
      state.lockCalls.push({
        method: 'groupsExist',
        ids: [...groupIds],
        ...(opts?.lock ? { lock: opts.lock } : {}),
      });
      const t = await resolveTenant(tx);
      return new Set(
        groupIds.map((id) => id.toLowerCase()).filter((id) => state.groups.has(`${t}:${id}`)),
      );
    },
    async getGroupIdsOf(tx, userId) {
      state.calls.getGroupIdsOf += 1;
      const t = await resolveTenant(tx);
      return [...state.groups.entries()]
        .filter(([key, members]) => key.startsWith(`${t}:`) && members.has(userId))
        .map(([key]) => key.slice(t.length + 1));
    },
    async listGroupMemberIds(tx, groupId) {
      return [...(state.groups.get(`${await resolveTenant(tx)}:${groupId}`) ?? [])];
    },
    async listActiveMemberIds(tx) {
      const t = await resolveTenant(tx);
      return [...state.members.entries()]
        .filter(([key, m]) => key.startsWith(`${t}:`) && m.status === 'active')
        .map(([key]) => key.slice(t.length + 1));
    },
  };
}

export interface FakeProjectsState {
  /** key `${tenantId}:${projectId}` */
  projects: Map<string, ProjectRef>;
  calls: { findById: number; listAll: number };
}

export function createFakeProjectsState(): FakeProjectsState {
  return { projects: new Map(), calls: { findById: 0, listAll: 0 } };
}

export function createFakeProjectsPort(state: FakeProjectsState): ProjectsReadPort {
  return {
    async findById(tx, projectId) {
      state.calls.findById += 1;
      return state.projects.get(`${await resolveTenant(tx)}:${projectId}`) ?? null;
    },
    async findByKey(tx, key) {
      const t = await resolveTenant(tx);
      return (
        [...state.projects.entries()].find(
          ([k, p]) => k.startsWith(`${t}:`) && p.key === key,
        )?.[1] ?? null
      );
    },
    async listAll(tx) {
      state.calls.listAll += 1;
      const t = await resolveTenant(tx);
      return [...state.projects.entries()].filter(([k]) => k.startsWith(`${t}:`)).map(([, p]) => p);
    },
  };
}

// ---------- repository ----------

interface RoleRow extends ProjectRole {
  tenantId: string;
}
interface SchemeRow extends PermissionScheme {
  tenantId: string;
}
interface GrantRow extends Grant {
  tenantId: string;
}
interface ActorRow extends RoleActor {
  tenantId: string;
  projectId: string;
  roleId: string;
  /** Drizzle: DB `clock_timestamp()`; fake: yazım anı (store.now). Yoksa en eski kabul edilir. */
  createdAt?: Date;
}
interface AssignmentRow {
  tenantId: string;
  projectId: string;
  schemeId: string;
  assignedAt: Date;
  assignedBy: string | null;
}

export interface InMemoryAuthzStore {
  roles: Map<string, RoleRow>;
  schemes: Map<string, SchemeRow>;
  grants: Map<string, GrantRow>;
  actors: ActorRow[];
  assignments: Map<string, AssignmentRow>;
  calls: { loadRules: number };
  /** Aktör satırı yazım anı (Drizzle'da DB saati); testler değiştirebilir. */
  now: () => Date;
}

/**
 * `now`: grant / aktör damgası ve `'tx_start'` (Drizzle'da tek DB saati). Harness'lar identity sahtesiyle AYNI saati
 * geçirir (üyelik `createdAt` = komut saati) — tablolar arası sınır karşılaştırması (BL-200/201) tek saatten.
 */
export function createInMemoryAuthzStore(opts: { now: () => Date }): InMemoryAuthzStore {
  return {
    roles: new Map(),
    schemes: new Map(),
    grants: new Map(),
    actors: [],
    assignments: new Map(),
    calls: { loadRules: 0 },
    now: opts.now,
  };
}

/** Drizzle `createdBefore` karşılığı (fake ms hassasiyetinde; `'tx_start'` → sahte saatin şimdisi). */
function isBefore(
  createdAt: Date | undefined,
  before: CreatedBefore | undefined,
  now: () => Date,
): boolean {
  if (before === undefined) return true;
  const bound = before === 'tx_start' ? now() : new Date(before);
  return (createdAt?.getTime() ?? 0) < bound.getTime();
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

/** Sözlük sırası karşılaştırma (bayt; `localeCompare` DEĞİL — PG uuid/`C` sırasıyla aynı kalsın). */
function byKeys(a: readonly string[], b: readonly string[]): number {
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i] ?? '';
    const y = b[i] ?? '';
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/** PG `uuid` semantiği: BÜYÜK harfli id argümanları küçük harfe çevrilir (BG-37; `withCanonicalUuidArgs`). */
export function createInMemoryAuthzRepository(store: InMemoryAuthzStore): AuthzRepository {
  return withCanonicalUuidArgs(buildInMemoryAuthzRepository(store));
}

function buildInMemoryAuthzRepository(store: InMemoryAuthzStore): AuthzRepository {
  const t = (ctx: AuthzCtx): string => {
    // gerçek repository filtreyi tutamaktan okur; fake ayrıca bağlamın tutarlılığını (tenantOfHandle) doğrular
    return tenantOfHandle(ctx.tx, ctx.tenantId, 'in-memory authz');
  };
  /** Drizzle: `created_at` = DB `clock_timestamp()`; sahte: `store.now()` (A7b S2). */
  const stamp = (grant: NewGrant): Grant => ({ ...clone(grant), createdAt: store.now() });
  const rolesOf = (tenantId: string) =>
    [...store.roles.values()].filter((r) => r.tenantId === tenantId);
  const schemesOf = (tenantId: string) =>
    [...store.schemes.values()].filter((s) => s.tenantId === tenantId);
  const grantsOf = (tenantId: string) =>
    [...store.grants.values()].filter((g) => g.tenantId === tenantId);
  const actorsOf = (tenantId: string) => store.actors.filter((a) => a.tenantId === tenantId);
  const assignmentsOf = (tenantId: string) =>
    [...store.assignments.values()].filter((a) => a.tenantId === tenantId);
  const strip = <T extends { tenantId: string }>(row: T): Omit<T, 'tenantId'> => {
    const { tenantId: _ignored, ...rest } = clone(row);
    return rest;
  };

  const assertRoleUnique = (tenantId: string, role: ProjectRole, exceptId?: string): void => {
    for (const other of rolesOf(tenantId)) {
      if (other.id === exceptId || other.id === role.id) continue;
      if (other.name.toLowerCase() === role.name.toLowerCase())
        throw new ConflictError('Bu adla bir rol zaten var');
      if (role.builtinKey && other.builtinKey === role.builtinKey)
        throw new ConflictError('builtin rol zaten var');
    }
  };
  const assertSchemeUnique = (tenantId: string, scheme: PermissionScheme): void => {
    for (const other of schemesOf(tenantId)) {
      if (other.id === scheme.id) continue;
      if (other.name.toLowerCase() === scheme.name.toLowerCase())
        throw new ConflictError('Bu adla bir scheme zaten var');
      if (scheme.isDefault && other.isDefault)
        throw new ConflictError('varsayılan scheme zaten var');
    }
  };
  const grantConflicts = (tenantId: string, grant: NewGrant): boolean =>
    grantsOf(tenantId).some(
      (g) => g.schemeId === grant.schemeId && grantKey(g) === grantKey(grant),
    );

  const actorMatch = (row: ActorRow, userId: string, groupIds: readonly string[]): boolean =>
    (row.type === 'user' && row.id === userId) ||
    (row.type === 'group' && groupIds.includes(row.id));

  return {
    roles: {
      async list(ctx) {
        return rolesOf(t(ctx))
          .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : 1))
          .map(strip);
      },
      async findById(ctx, roleId) {
        const row = store.roles.get(roleId);
        return row && row.tenantId === t(ctx) ? strip(row) : null;
      },
      async existingIds(ctx, roleIds) {
        const tenantId = t(ctx);
        return [...new Set(roleIds)]
          .filter((id) => store.roles.get(id)?.tenantId === tenantId)
          .sort((a, b) => byKeys([a], [b]));
      },
      async findBuiltin(ctx, key) {
        const row = rolesOf(t(ctx)).find((r) => r.builtinKey === key);
        return row ? strip(row) : null;
      },
      async findByName(ctx, name) {
        const row = rolesOf(t(ctx)).find((r) => r.name.toLowerCase() === name.toLowerCase());
        return row ? strip(row) : null;
      },
      async count(ctx) {
        return rolesOf(t(ctx)).length;
      },
      async insert(ctx, role) {
        assertRoleUnique(t(ctx), role);
        store.roles.set(role.id, { ...clone(role), tenantId: t(ctx) });
      },
      async insertIfAbsent(ctx, roles) {
        let inserted = 0;
        for (const role of roles) {
          try {
            assertRoleUnique(t(ctx), role);
          } catch {
            continue;
          }
          store.roles.set(role.id, { ...clone(role), tenantId: t(ctx) });
          inserted += 1;
        }
        return inserted;
      },
      async update(ctx, roleId, patch) {
        const row = store.roles.get(roleId);
        if (!row || row.tenantId !== t(ctx)) return null;
        const next = { ...row, ...patch };
        assertRoleUnique(t(ctx), next, roleId);
        store.roles.set(roleId, next);
        return strip(next);
      },
      async delete(ctx, roleId) {
        const row = store.roles.get(roleId);
        if (!row || row.tenantId !== t(ctx)) return false;
        store.roles.delete(roleId);
        store.actors = store.actors.filter(
          (a) => !(a.tenantId === row.tenantId && a.roleId === roleId),
        ); // CASCADE
        return true;
      },
    },

    roleActors: {
      // sıra Drizzle ile aynı (BL-118): ORDER BY role_id, actor_type, actor_id — uuid/text bayt sırası
      async listForProject(ctx, projectId) {
        return actorsOf(t(ctx))
          .filter((a) => a.projectId === projectId)
          .map((a) => ({ roleId: a.roleId, type: a.type, id: a.id }))
          .sort((a, b) => byKeys([a.roleId, a.type, a.id], [b.roleId, b.type, b.id]));
      },
      async listForProjectRole(ctx, projectId, roleId) {
        return actorsOf(t(ctx))
          .filter((a) => a.projectId === projectId && a.roleId === roleId)
          .map((a) => ({ type: a.type, id: a.id }))
          .sort((a, b) => byKeys([a.type, a.id], [b.type, b.id]));
      },
      async listForRole(ctx, roleId) {
        return actorsOf(t(ctx))
          .filter((a) => a.roleId === roleId)
          .map((a) => ({ projectId: a.projectId, type: a.type, id: a.id }));
      },
      async insertMany(ctx, projectId, roleId, actors, _createdBy) {
        const tenantId = t(ctx);
        const role = store.roles.get(roleId);
        if (!role || role.tenantId !== tenantId) throw new ValidationError('Rol bulunamadı');
        for (const actor of actors) {
          const exists = store.actors.some(
            (a) =>
              a.tenantId === tenantId &&
              a.projectId === projectId &&
              a.roleId === roleId &&
              a.type === actor.type &&
              a.id === actor.id,
          );
          if (!exists) {
            store.actors.push({
              tenantId,
              projectId,
              roleId,
              type: actor.type,
              id: actor.id,
              createdAt: store.now(),
            });
          }
        }
      },
      async deleteMany(ctx, projectId, roleId, actors) {
        const tenantId = t(ctx);
        store.actors = store.actors.filter(
          (a) =>
            !(
              a.tenantId === tenantId &&
              a.projectId === projectId &&
              a.roleId === roleId &&
              actors.some((x) => x.type === a.type && x.id === a.id)
            ),
        );
      },
      async deleteByActor(ctx, actor, opts) {
        const tenantId = t(ctx);
        const before = store.actors.length;
        store.actors = store.actors.filter(
          (a) =>
            !(
              a.tenantId === tenantId &&
              a.type === actor.type &&
              a.id === actor.id &&
              isBefore(a.createdAt, opts?.createdBefore, store.now)
            ),
        );
        return before - store.actors.length;
      },
      async deleteByProject(ctx, projectId) {
        const tenantId = t(ctx);
        const before = store.actors.length;
        store.actors = store.actors.filter(
          (a) => !(a.tenantId === tenantId && a.projectId === projectId),
        );
        return before - store.actors.length;
      },
    },

    schemes: {
      async list(ctx) {
        const tenantId = t(ctx);
        return schemesOf(tenantId)
          .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : 1))
          .map((s) => ({
            ...strip(s),
            projectCount: assignmentsOf(tenantId).filter((a) => a.schemeId === s.id).length,
          }));
      },
      async findById(ctx, schemeId) {
        const row = store.schemes.get(schemeId);
        return row && row.tenantId === t(ctx) ? strip(row) : null;
      },
      /** Tek iş parçacıklı fake'te kilit yok; semantik findById ile aynı. */
      async findByIdForUpdate(ctx, schemeId) {
        const row = store.schemes.get(schemeId);
        return row && row.tenantId === t(ctx) ? strip(row) : null;
      },
      async findDefault(ctx) {
        const row = schemesOf(t(ctx)).find((s) => s.isDefault);
        return row ? strip(row) : null;
      },
      async findByName(ctx, name) {
        const row = schemesOf(t(ctx)).find((s) => s.name.toLowerCase() === name.toLowerCase());
        return row ? strip(row) : null;
      },
      async count(ctx) {
        return schemesOf(t(ctx)).length;
      },
      async insert(ctx, scheme) {
        assertSchemeUnique(t(ctx), scheme);
        store.schemes.set(scheme.id, { ...clone(scheme), tenantId: t(ctx) });
      },
      async insertDefaultIfAbsent(ctx, scheme) {
        try {
          assertSchemeUnique(t(ctx), { ...scheme, isDefault: true });
        } catch {
          return false;
        }
        store.schemes.set(scheme.id, { ...clone(scheme), isDefault: true, tenantId: t(ctx) });
        return true;
      },
      async update(ctx, schemeId, patch) {
        const row = store.schemes.get(schemeId);
        if (!row || row.tenantId !== t(ctx)) return null;
        const next = { ...row, ...patch };
        assertSchemeUnique(t(ctx), next);
        store.schemes.set(schemeId, next);
        return strip(next);
      },
      async delete(ctx, schemeId) {
        const tenantId = t(ctx);
        const row = store.schemes.get(schemeId);
        if (!row || row.tenantId !== tenantId || row.isDefault) return false; // is_default=false koşulu (M1)
        if (assignmentsOf(tenantId).some((a) => a.schemeId === schemeId)) {
          throw new ConflictError('Scheme projelere atanmış (RESTRICT)', {
            details: { reason: 'IN_USE' },
          });
        }
        store.schemes.delete(schemeId);
        for (const [id, grant] of store.grants)
          if (grant.schemeId === schemeId) store.grants.delete(id); // CASCADE
        return true;
      },
      async setDefault(ctx, { fromId, toId, at }) {
        const tenantId = t(ctx);
        const from = store.schemes.get(fromId);
        const to = store.schemes.get(toId);
        if (!to || to.tenantId !== tenantId) throw new NotFoundError('Permission scheme not found');
        if (from && from.tenantId === tenantId)
          store.schemes.set(fromId, { ...from, isDefault: false, updatedAt: at });
        store.schemes.set(toId, { ...to, isDefault: true, updatedAt: at });
      },
    },

    grants: {
      async listForScheme(ctx, schemeId) {
        return grantsOf(t(ctx))
          .filter((g) => g.schemeId === schemeId)
          .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : 1))
          .map(strip);
      },
      async count(ctx, schemeId) {
        return grantsOf(t(ctx)).filter((g) => g.schemeId === schemeId).length;
      },
      async insert(ctx, grant) {
        const tenantId = t(ctx);
        const scheme = store.schemes.get(grant.schemeId);
        if (!scheme || scheme.tenantId !== tenantId) throw new ValidationError('Scheme bulunamadı');
        if (grantConflicts(tenantId, grant)) throw new ConflictError('Aynı grant zaten var');
        const stored = stamp(grant);
        store.grants.set(grant.id, { ...stored, tenantId });
        return clone(stored);
      },
      async insertMany(ctx, grants) {
        const tenantId = t(ctx);
        for (const grant of grants) {
          const scheme = store.schemes.get(grant.schemeId);
          if (!scheme || scheme.tenantId !== tenantId)
            throw new ValidationError('Scheme bulunamadı');
          if (grantConflicts(tenantId, grant)) throw new ConflictError('Aynı grant zaten var');
        }
        const stored = grants.map(stamp);
        for (const grant of stored) store.grants.set(grant.id, { ...grant, tenantId });
        return stored.map((grant) => clone(grant));
      },
      async insertIfAbsent(ctx, grants) {
        const tenantId = t(ctx);
        // tek çok-satırlı INSERT gibi: bilinmeyen scheme (FK) önce, hiçbir satır yazılmadan (Drizzle 23503 → 422)
        for (const grant of grants) {
          const scheme = store.schemes.get(grant.schemeId);
          if (!scheme || scheme.tenantId !== tenantId)
            throw new ValidationError('Scheme bulunamadı');
        }
        let inserted = 0;
        for (const grant of grants) {
          if (grantConflicts(tenantId, grant)) continue;
          store.grants.set(grant.id, { ...stamp(grant), tenantId });
          inserted += 1;
        }
        return inserted;
      },
      async findById(ctx, schemeId, grantId) {
        const row = store.grants.get(grantId);
        return row && row.tenantId === t(ctx) && row.schemeId === schemeId ? strip(row) : null;
      },
      // Drizzle sözleşmesi: tekil, id sıralı; sınır ms hassasiyetinde (sahte veri ms — µs yalnızca Postgres'te)
      async residueGranteeIds(ctx, schemeId, bounds) {
        const tenantId = t(ctx);
        const before = new Map(bounds.map((b) => [b.userId, b.before]));
        const ids = grantsOf(tenantId)
          .filter((g) => g.schemeId === schemeId && g.granteeType === 'user' && g.granteeId)
          .filter((g) => {
            const bound = before.get(g.granteeId!);
            return bound !== undefined && isBefore(g.createdAt, bound, store.now);
          })
          .map((g) => g.granteeId!);
        return [...new Set(ids)].sort((a, b) => byKeys([a], [b]));
      },
      async deleteMany(ctx, grantIds) {
        const tenantId = t(ctx);
        const removed: string[] = [];
        for (const id of [...new Set(grantIds)].sort((a, b) => byKeys([a], [b]))) {
          const row = store.grants.get(id);
          if (row && row.tenantId === tenantId) {
            store.grants.delete(id);
            removed.push(id);
          }
        }
        return removed;
      },
      async deleteByGrantee(ctx, granteeType, granteeId, opts) {
        const tenantId = t(ctx);
        const removed: Grant[] = [];
        for (const [id, row] of store.grants) {
          if (
            row.tenantId === tenantId &&
            row.granteeType === granteeType &&
            row.granteeId === granteeId &&
            isBefore(row.createdAt, opts?.createdBefore, store.now)
          ) {
            store.grants.delete(id);
            removed.push(strip(row));
          }
        }
        return removed;
      },
    },

    assignments: {
      async get(ctx, projectId) {
        const row = store.assignments.get(`${t(ctx)}:${projectId}`);
        return row ? { schemeId: row.schemeId, assignedAt: row.assignedAt } : null;
      },
      async listAll(ctx) {
        return new Map(assignmentsOf(t(ctx)).map((a) => [a.projectId, a.schemeId]));
      },
      async countForScheme(ctx, schemeId) {
        return assignmentsOf(t(ctx)).filter((a) => a.schemeId === schemeId).length;
      },
      async count(ctx) {
        return assignmentsOf(t(ctx)).length;
      },
      async upsert(ctx, { projectId, schemeId, assignedBy, at }) {
        const tenantId = t(ctx);
        const scheme = store.schemes.get(schemeId);
        if (!scheme || scheme.tenantId !== tenantId) throw new ValidationError('Scheme bulunamadı');
        store.assignments.set(`${tenantId}:${projectId}`, {
          tenantId,
          projectId,
          schemeId,
          assignedAt: at,
          assignedBy,
        });
      },
      async delete(ctx, projectId) {
        return store.assignments.delete(`${t(ctx)}:${projectId}`);
      },
    },

    effective: {
      async loadRules(ctx, query) {
        store.calls.loadRules += 1;
        const tenantId = t(ctx);
        const roleIds = new Set(
          actorsOf(tenantId)
            .filter(
              (a) => a.projectId === query.projectId && actorMatch(a, query.userId, query.groupIds),
            )
            .map((a) => a.roleId),
        );
        return grantsOf(tenantId)
          .filter((g) => g.schemeId === query.schemeId)
          .filter((g) => {
            switch (g.granteeType) {
              case 'anyone_logged_in':
              case 'assignee':
              case 'reporter':
                return true;
              case 'user':
                return g.granteeId === query.userId;
              case 'group':
                return g.granteeId !== null && query.groupIds.includes(g.granteeId);
              case 'project_lead':
                return query.isLead;
              case 'project_role':
                return g.granteeId !== null && roleIds.has(g.granteeId);
            }
          })
          .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : 1))
          .map((g): EffectiveRule => ({
            permission: g.permission,
            granteeType: g.granteeType,
            granteeId: g.granteeId,
            condition: clone(g.condition),
          }));
      },
    },

    browse: {
      async staticSchemeIds(ctx, userId, groupIds) {
        return [
          ...new Set(
            grantsOf(t(ctx))
              .filter(
                (g) =>
                  g.permission === 'project.browse' &&
                  (g.granteeType === 'anyone_logged_in' ||
                    (g.granteeType === 'user' && g.granteeId === userId) ||
                    (g.granteeType === 'group' &&
                      g.granteeId !== null &&
                      groupIds.includes(g.granteeId))),
              )
              .map((g) => g.schemeId),
          ),
        ];
      },
      async roleProjectIds(ctx, userId, groupIds, defaultSchemeId) {
        const tenantId = t(ctx);
        const out = new Set<string>();
        for (const actor of actorsOf(tenantId).filter((a) => actorMatch(a, userId, groupIds))) {
          const schemeId =
            store.assignments.get(`${tenantId}:${actor.projectId}`)?.schemeId ?? defaultSchemeId;
          if (!schemeId) continue;
          const granted = grantsOf(tenantId).some(
            (g) =>
              g.schemeId === schemeId &&
              g.permission === 'project.browse' &&
              g.granteeType === 'project_role' &&
              g.granteeId === actor.roleId,
          );
          if (granted) out.add(actor.projectId);
        }
        return [...out];
      },
      async leadSchemeIds(ctx) {
        return [
          ...new Set(
            grantsOf(t(ctx))
              .filter((g) => g.permission === 'project.browse' && g.granteeType === 'project_lead')
              .map((g) => g.schemeId),
          ),
        ];
      },
      async grantsFor(ctx, schemeId, permission) {
        return grantsOf(t(ctx))
          .filter((g) => g.schemeId === schemeId && g.permission === permission)
          .map((g) => ({
            permission: g.permission,
            granteeType: g.granteeType,
            granteeId: g.granteeId,
            condition: clone(g.condition),
          }));
      },
    },
  };
}
