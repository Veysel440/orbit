import type { DbBound, DbInstant } from '@orbit/core';
import type { BuiltinRoleKey, MembershipStatus, RoleActor } from '@orbit/contracts';
import type { TenantTx } from '@orbit/db';

import type { EffectiveRule } from '../domain/effective.js';
import type { ProjectRole } from '../domain/role.js';
import type { Grant, GrantSpec, PermissionScheme } from '../domain/scheme.js';
import type { AuthzCtx } from './context.js';

/**
 * authz'nin dış dünyaya açılan kapıları (plan §7.4; K2: authz hiçbir modüle bağımlı değil — port'ları
 * kendisi tanımlar, composition root gerçek modülleri geçirir). Gerçek adaptörler `infrastructure/`,
 * fake'ler `src/testing/` altında.
 */

/**
 * Üyelik görünümü. `sinceExact`: üyeliğin başladığı an (DB `created_at`), µs kanonik DB metni — kalıntı sınırı her yerde
 * SQL'de bununla karşılaştırılır (uzlaştırma, BL-200 kopya kontrolü). `since`: aynı an, ms'e kırpılmış `Date` (görüntü).
 */
export interface MembershipView {
  status: MembershipStatus;
  isTenantAdmin: boolean;
  since: Date;
  sinceExact: DbInstant;
}

/** Referans kilidi (FK emülasyonu): `FOR KEY SHARE` — satır çağıranın tx'i bitene kadar silinemez. */
export interface ReferenceLockOption {
  lock?: 'key_share';
}

/**
 * identity.readPort ile yapısal olarak aynı (M7-identity.plan.md §7.3; A7b BL-52 toplu metotlar). Aktör/grantee
 * yazan her komut referansları `{ lock: 'key_share' }` ile sabitler — kanonik sıra S → R → G → M (önce gruplar).
 */
export interface IdentityReadPort {
  /** Kilitsiz (decision / effective-loader sıcak yolu). */
  getMembership(tx: TenantTx, userId: string): Promise<MembershipView | null>;
  /** Tek sorgu; anahtar kanonik küçük harf id; üye olmayan id yok. */
  getMemberships(
    tx: TenantTx,
    userIds: readonly string[],
    opts?: ReferenceLockOption,
  ): Promise<Map<string, MembershipView>>;
  /** Bu tenant'ta var olan grup id'leri (küçük harf; boş grup ≠ yok grup). */
  groupsExist(
    tx: TenantTx,
    groupIds: readonly string[],
    opts?: ReferenceLockOption,
  ): Promise<Set<string>>;
  getGroupIdsOf(tx: TenantTx, userId: string): Promise<string[]>;
  listGroupMemberIds(tx: TenantTx, groupId: string): Promise<string[]>;
  listActiveMemberIds(tx: TenantTx): Promise<string[]>;
}

/** Yeni grant: `createdAt` DB'de damgalanır (`clock_timestamp()`, A7b S2); dönen `Grant` taşır. */
export type NewGrant = Omit<Grant, 'createdAt'>;

/**
 * Uzlaştırma sınırı (BG-68): üyeliğin başladığı an (`DbInstant`) ya da `'tx_start'` — üyelik yokken bu temizlik tx'inin
 * başlangıcı (BL-201): okuma ile silme arasında yeniden davet + yeni yazım commit ederse onlar tx başlangıcından SONRA
 * damgalıdır ve kalır; eski kalıntılar silmenin commit'inden, yani tx başlangıcından önce. ÖNKOŞUL: temizlik tx'i
 * tetikleyicinin (çıkarmanın) commit'inden sonra açılır (consumer) — senkron yolda bkz. `DbBound`.
 */
export type CreatedBefore = DbBound;

export interface ProjectRef {
  id: string;
  key: string;
  leadId: string | null;
  archived: boolean;
}

/** M1 gelene kadar stub (§7.4): `findById` uuid'yi kabul eder, `findByKey` null, `listAll` boş. */
export interface ProjectsReadPort {
  findById(tx: TenantTx, projectId: string): Promise<ProjectRef | null>;
  findByKey(tx: TenantTx, key: string): Promise<ProjectRef | null>;
  /** Arşivsiz projeler (browsableProjects). */
  listAll(tx: TenantTx): Promise<ProjectRef[]>;
}

/**
 * L2 cache deposu (ioredis adaptörü + in-memory). Hatalar FIRLATILIR; effective-loader yakalar ve
 * fail-safe davranır (DB'den hesapla + WARN; asla fail-open/deny değil).
 */
export interface AuthzCacheStore {
  mget(keys: readonly string[]): Promise<(string | null)[]>;
  set(key: string, value: string, ttlSec: number): Promise<void>;
  /** Tek pipeline (invalidator: ≤ 500 gen bump = 1 RTT). */
  setMany(entries: ReadonlyArray<{ key: string; value: string; ttlSec: number }>): Promise<void>;
  /** SET NX GET: anahtar varsa mevcut değer, yoksa yazılan `value` döner (gen üretimi). */
  setIfAbsent(key: string, value: string, ttlSec: number): Promise<string>;
  /** Tek pipeline (1 RTT): gen anahtarları + veri anahtarı. */
  readWithGens(
    dataKey: string,
    genKeys: readonly string[],
  ): Promise<{ data: string | null; gens: (string | null)[] }>;
}

export interface RoleActorRow extends RoleActor {
  roleId: string;
}

export interface EffectiveRulesQuery {
  schemeId: string;
  projectId: string;
  userId: string;
  groupIds: readonly string[];
  isLead: boolean;
}

export interface AuthzRepository {
  roles: {
    list(ctx: AuthzCtx): Promise<ProjectRole[]>;
    /**
     * `lock: 'key_share'` → aktör/grant yazımı rolü sabitler (setRoleActors, BL-197); `'update'` → roles.delete (BG-66):
     * eşzamanlı yazım ya önce commit eder (silme onu da siler) ya rolü bulamaz.
     */
    findById(
      ctx: AuthzCtx,
      roleId: string,
      opts?: { lock?: 'key_share' | 'update' },
    ): Promise<ProjectRole | null>;
    /** Var olan rol id'leri (`ORDER BY id`, küçük harf); `project_role` grantee doğrulaması (BG-66). */
    existingIds(
      ctx: AuthzCtx,
      roleIds: readonly string[],
      opts?: ReferenceLockOption,
    ): Promise<string[]>;
    findBuiltin(ctx: AuthzCtx, key: BuiltinRoleKey): Promise<ProjectRole | null>;
    /** Büyük/küçük harf duyarsız (`lower(name)`; `project_roles_name` index'i). */
    findByName(ctx: AuthzCtx, name: string): Promise<ProjectRole | null>;
    count(ctx: AuthzCtx): Promise<number>;
    insert(ctx: AuthzCtx, role: ProjectRole): Promise<void>;
    /** Idempotent (ON CONFLICT DO NOTHING); eklenen satır sayısı döner. */
    insertIfAbsent(ctx: AuthzCtx, roles: readonly ProjectRole[]): Promise<number>;
    update(
      ctx: AuthzCtx,
      roleId: string,
      patch: { name?: string; description?: string | null; updatedAt: Date },
    ): Promise<ProjectRole | null>;
    delete(ctx: AuthzCtx, roleId: string): Promise<boolean>;
  };
  roleActors: {
    listForProject(ctx: AuthzCtx, projectId: string): Promise<RoleActorRow[]>;
    listForProjectRole(ctx: AuthzCtx, projectId: string, roleId: string): Promise<RoleActor[]>;
    /** Rol silme event'i için: rolün tüm (proje, aktör) satırları. */
    listForRole(ctx: AuthzCtx, roleId: string): Promise<Array<{ projectId: string } & RoleActor>>;
    insertMany(
      ctx: AuthzCtx,
      projectId: string,
      roleId: string,
      actors: readonly RoleActor[],
      createdBy: string | null,
    ): Promise<void>;
    deleteMany(
      ctx: AuthzCtx,
      projectId: string,
      roleId: string,
      actors: readonly RoleActor[],
    ): Promise<void>;
    /** `createdBefore`: yalnızca bu andan önce yazılmış satırlar (uzlaştırma, BG-68; bkz. `CreatedBefore`). */
    deleteByActor(
      ctx: AuthzCtx,
      actor: RoleActor,
      opts?: { createdBefore?: CreatedBefore },
    ): Promise<number>;
    deleteByProject(ctx: AuthzCtx, projectId: string): Promise<number>;
  };
  schemes: {
    list(ctx: AuthzCtx): Promise<Array<PermissionScheme & { projectCount: number }>>;
    findById(ctx: AuthzCtx, schemeId: string): Promise<PermissionScheme | null>;
    /** Satır kilidi (`FOR NO KEY UPDATE`): grant yazan komutlar sayı/bütçe denetimini sıraya dizer (BL-189). */
    findByIdForUpdate(ctx: AuthzCtx, schemeId: string): Promise<PermissionScheme | null>;
    findDefault(ctx: AuthzCtx): Promise<PermissionScheme | null>;
    findByName(ctx: AuthzCtx, name: string): Promise<PermissionScheme | null>;
    count(ctx: AuthzCtx): Promise<number>;
    insert(ctx: AuthzCtx, scheme: PermissionScheme): Promise<void>;
    /** Idempotent: `permission_schemes_default` partial unique'i hedef alır; eklendiyse true. */
    insertDefaultIfAbsent(ctx: AuthzCtx, scheme: PermissionScheme): Promise<boolean>;
    update(
      ctx: AuthzCtx,
      schemeId: string,
      patch: { name?: string; description?: string | null; updatedAt: Date },
    ): Promise<PermissionScheme | null>;
    delete(ctx: AuthzCtx, schemeId: string): Promise<boolean>;
    /** Tek tx: mevcut varsayılanı FOR UPDATE kilitle → eskiyi false → yeniyi true (yarışta 23505 → 409). */
    setDefault(ctx: AuthzCtx, params: { fromId: string; toId: string; at: Date }): Promise<void>;
  };
  grants: {
    listForScheme(ctx: AuthzCtx, schemeId: string): Promise<Grant[]>;
    count(ctx: AuthzCtx, schemeId: string): Promise<number>;
    /** `created_at` = DB `clock_timestamp()` (A7b S2); dönen grant'in `createdAt`'ı DB'den. */
    insert(ctx: AuthzCtx, grant: NewGrant): Promise<Grant>;
    /** Tek çok satırlı INSERT (replace / kopya); tekrar → 23505 → ConflictError. Girdi sırasıyla döner. */
    insertMany(ctx: AuthzCtx, grants: readonly NewGrant[]): Promise<Grant[]>;
    /** Idempotent (`permission_grants_unique` ON CONFLICT); eklenen sayı. */
    insertIfAbsent(ctx: AuthzCtx, grants: readonly NewGrant[]): Promise<number>;
    findById(ctx: AuthzCtx, schemeId: string, grantId: string): Promise<Grant | null>;
    /**
     * BL-200: verilen kullanıcılardan, bu scheme'de üyeliğinin başlangıcından ÖNCE yazılmış user grant'i olanlar (önceki
     * üyelikten kalıntı). Sınır karşılaştırması SQL'de, µs (`created_at < before::timestamptz`); tek sorgu.
     */
    residueGranteeIds(
      ctx: AuthzCtx,
      schemeId: string,
      bounds: ReadonlyArray<{ userId: string; before: DbInstant }>,
    ): Promise<string[]>;
    /** Gerçekten silinen id'ler; satırlar `ORDER BY id` ile kilitlenir (İ1: global sıra, iki satırlı döngü yok). */
    deleteMany(ctx: AuthzCtx, grantIds: readonly string[]): Promise<string[]>;
    /** Silinen grant'ler (event `removed` listesi için); id sıralı kilit; `createdBefore` → uzlaştırma (BG-68). */
    deleteByGrantee(
      ctx: AuthzCtx,
      granteeType: 'user' | 'group' | 'project_role',
      granteeId: string,
      opts?: { createdBefore?: CreatedBefore },
    ): Promise<Grant[]>;
  };
  assignments: {
    get(ctx: AuthzCtx, projectId: string): Promise<{ schemeId: string; assignedAt: Date } | null>;
    /** projectId → schemeId (browsable). */
    listAll(ctx: AuthzCtx): Promise<Map<string, string>>;
    countForScheme(ctx: AuthzCtx, schemeId: string): Promise<number>;
    /** Tenant'ın atama satırı sayısı (BG-30 tavanı). */
    count(ctx: AuthzCtx): Promise<number>;
    upsert(
      ctx: AuthzCtx,
      params: { projectId: string; schemeId: string; assignedBy: string | null; at: Date },
    ): Promise<void>;
    delete(ctx: AuthzCtx, projectId: string): Promise<boolean>;
  };
  effective: {
    /** Tek sorgu: anyone/assignee/reporter + user=u + group∈G + lead (isLead) + role via (u ∨ G) aktörleri. */
    loadRules(ctx: AuthzCtx, query: EffectiveRulesQuery): Promise<EffectiveRule[]>;
  };
  browse: {
    /** `project.browse` grant'i anyone / user=u / group∈G olan scheme id'leri. */
    staticSchemeIds(ctx: AuthzCtx, userId: string, groupIds: readonly string[]): Promise<string[]>;
    /** actors(u ∨ G) ⋈ grant(browse, project_role) ⋈ COALESCE(assignment, default) → proje id'leri. */
    roleProjectIds(
      ctx: AuthzCtx,
      userId: string,
      groupIds: readonly string[],
      defaultSchemeId: string | null,
    ): Promise<string[]>;
    /** `project.browse` → `project_lead` grant'i olan scheme id'leri. */
    leadSchemeIds(ctx: AuthzCtx): Promise<string[]>;
    /** Verilen scheme'de `permission` için grant'ler (usersWithPermission; statik tipler). */
    grantsFor(ctx: AuthzCtx, schemeId: string, permission: string): Promise<GrantSpec[]>;
  };
}
