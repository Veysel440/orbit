/**
 * IdentityRepository sözleşme takımı (BL-47) — in-memory fake ile Drizzle repository AYNI senaryoları geçmeli.
 *
 * Koşucular:
 *   test/unit/identity-repository.contract.test.ts         in-memory (senaryo başına taze store)
 *   test/integration/identity-repository.contract.test.ts  Postgres (senaryo başına yeni tenant) + postgres-only blok
 *
 * Kurallar:
 *  - Tohumlama YALNIZCA repo'nun kendi yazma metotlarıyla (`tenants.insert`, `users.insert`, `members.insert`…) ve
 *    `env.inTenant` içinde yapılır → iki implementasyonda aynı kod, implementasyona özgü seed yok.
 *  - Her yazma çağrısı kendi `inTenant`'ında: Postgres'te patlayan ifade tx'i düşürür, sonraki okuma yeni tx ister.
 *  - Global tablolar (tenants/users) paylaşımlıdır: slug/e-posta `contractNamespace(env.tenantId)` altında üretilir;
 *    Postgres koşucusu teardown'da bu isim alanını temizler.
 *  - Hata iddiası tiple (`ValidationError`/`ConflictError`), mesaj metniyle değil.
 */
import { ConflictError, FixedClock, NotFoundError, ValidationError, uuidv7 } from '@orbit/core';
import type { GlobalExecutor } from '@orbit/db';
import { defineRepositoryContract, type ContractEnvBase } from '@orbit/db/testing/contract';
import { expect } from 'vitest';

import type {
  ApiTokenRecord,
  IdentityLink,
  IdentityRepository,
  SessionRecord,
} from '../../src/application/ports.js';
import type { Group } from '../../src/domain/group.js';
import type { Membership } from '../../src/domain/membership.js';
import type { Tenant } from '../../src/domain/tenant.js';
import type { User } from '../../src/domain/user.js';

export interface IdentityContractEnv extends ContractEnvBase<IdentityRepository> {
  /** Global tablo okumaları (tenants/users/user_identities): in-memory'de `noopExecutor`, Postgres'te `db.db`. */
  global: GlobalExecutor;
}

// ---------- sabit zaman ----------

const DAY_MS = 24 * 60 * 60 * 1000;
const clock = new FixedClock('2026-09-15T10:00:00.000Z');
export const NOW = clock.now();
const LATER = new Date(NOW.getTime() + 60 * 60 * 1000);
/** purge sınırı ve çevresi (eski `in-memory-repo.test.ts` / `sessions-and-tokens.test.ts` ile aynı). */
const BEFORE = new Date(NOW.getTime() - 30 * DAY_MS);
const OLDER = new Date(BEFORE.getTime() - DAY_MS);
const NEWER = new Date(BEFORE.getTime() + DAY_MS);
const FUTURE = new Date(NOW.getTime() + 30 * DAY_MS);

// ---------- isim alanı + fabrikalar ----------

/**
 * Senaryonun global isim alanı: slug `<ns>-<etiket>`, e-posta `<etiket>@<ns>.test`. Postgres'te tenants/users
 * global ve paylaşımlı; teardown bu alanı siler. `tenants.slug` CHECK'i: küçük harf, 3..40.
 */
export function contractNamespace(tenantId: string): string {
  return `c${tenantId.replace(/-/g, '').slice(-12)}`;
}

export function tenantRecord(ns: string, id: string, label: string): Tenant {
  return {
    id,
    slug: `${ns}-${label}`,
    name: `Tenant ${label}`,
    plan: 'free',
    settings: {},
    createdAt: NOW,
    updatedAt: NOW,
    deletedAt: null,
  };
}

export function userRecord(ns: string, label: string): User {
  return {
    id: uuidv7(),
    kind: 'user',
    email: `${label}@${ns}.test`,
    name: `User ${label}`,
    avatarUrl: null,
    locale: 'tr-TR',
    timezone: 'Europe/Istanbul',
    createdAt: NOW,
    updatedAt: NOW,
  };
}

export function membershipRecord(
  tenantId: string,
  userId: string,
  overrides: Partial<Membership> = {},
): Membership {
  return {
    tenantId,
    userId,
    status: 'active',
    isTenantAdmin: false,
    invitedBy: null,
    invitedAt: NOW,
    joinedAt: NOW,
    suspendedAt: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

/**
 * Okunan üyelik satırının beklenen şekli: `created_at` implementasyonun saatinden gelir (A7b S2 — Drizzle'da DB
 * `clock_timestamp()`, girdideki `createdAt` yok sayılır; fake'te clock) → sözleşme yalnızca "bir Date" der. DB saatinin
 * kendisi postgres-only blokta pinli (test/integration/identity-repository.contract.test.ts).
 */
export function storedMembership(membership: Membership): Membership {
  return { ...membership, createdAt: expect.any(Date) as unknown as Date };
}

/** Kod birimi sırası — PG `uuid` sıralaması küçük harfli kanonik metinde aynı (ORDER BY user_id / id). */
function byCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function groupRecord(tenantId: string, name: string): Group {
  return {
    id: uuidv7(),
    tenantId,
    name,
    description: null,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

export function sessionRecord(
  tenantId: string,
  userId: string,
  overrides: Partial<SessionRecord> = {},
): SessionRecord {
  return {
    id: uuidv7(),
    tenantId,
    userId,
    secretHash: `hash-${uuidv7()}`,
    method: 'dev',
    ip: null,
    userAgent: 'vitest',
    createdAt: OLDER,
    lastSeenAt: OLDER,
    expiresAt: FUTURE,
    revokedAt: null,
    revokeReason: null,
    ...overrides,
  };
}

export function apiTokenRecord(
  tenantId: string,
  userId: string,
  overrides: Partial<ApiTokenRecord> = {},
): ApiTokenRecord {
  return {
    id: uuidv7(),
    tenantId,
    userId,
    name: 'token',
    secretHash: `hash-${uuidv7()}`,
    tokenPrefix: 'orbt_0000000',
    scopes: ['read'],
    createdBy: userId,
    createdAt: NOW,
    lastUsedAt: null,
    expiresAt: null,
    revokedAt: null,
    ...overrides,
  };
}

// ---------- tohumlama (repo yazma metotlarıyla) ----------

/** Tenant satırı; `tenantId` verilmezse senaryonun tenant'ı (`label` slug son eki). */
export async function seedTenant(
  env: IdentityContractEnv,
  tenantId: string = env.tenantId,
  label = 'a',
): Promise<Tenant> {
  const tenant = tenantRecord(contractNamespace(env.tenantId), tenantId, label);
  await env.inTenant((tx) => env.repo.tenants.insert(tx, tenant), tenantId);
  return tenant;
}

/** Üyeliği OLMAYAN global kullanıcı. */
export async function seedUser(env: IdentityContractEnv, label: string): Promise<User> {
  const user = userRecord(contractNamespace(env.tenantId), label);
  await env.inTenant((tx) => env.repo.users.insert(tx, user));
  return user;
}

export async function seedMembership(
  env: IdentityContractEnv,
  user: User,
  tenantId: string = env.tenantId,
  overrides: Partial<Membership> = {},
): Promise<Membership> {
  const membership = membershipRecord(tenantId, user.id, overrides);
  await env.inTenant((tx) => env.repo.members.insert(tx, membership), tenantId);
  return membership;
}

/** Kullanıcı + senaryo tenant'ında aktif üyelik. */
export async function seedMember(
  env: IdentityContractEnv,
  label: string,
  tenantId: string = env.tenantId,
): Promise<User> {
  const user = await seedUser(env, label);
  await seedMembership(env, user, tenantId);
  return user;
}

export async function seedGroup(
  env: IdentityContractEnv,
  name: string,
  tenantId: string = env.tenantId,
): Promise<Group> {
  const group = groupRecord(tenantId, name);
  await env.inTenant((tx) => env.repo.groups.insert(tx, group), tenantId);
  return group;
}

export async function seedSessions(
  env: IdentityContractEnv,
  rows: readonly SessionRecord[],
  tenantId: string = env.tenantId,
): Promise<void> {
  await env.inTenant(async (tx) => {
    for (const row of rows) await env.repo.sessions.insert(tx, row);
  }, tenantId);
}

export async function seedApiTokens(
  env: IdentityContractEnv,
  rows: readonly ApiTokenRecord[],
  tenantId: string = env.tenantId,
): Promise<void> {
  await env.inTenant(async (tx) => {
    for (const row of rows) await env.repo.apiTokens.insert(tx, row);
  }, tenantId);
}

/** Verilen oturum id'lerinden hâlâ okunabilenler (sıra korunur). */
async function survivingSessionIds(
  env: IdentityContractEnv,
  ids: readonly string[],
  tenantId: string = env.tenantId,
): Promise<string[]> {
  return env.inTenant(async (tx) => {
    const alive: string[] = [];
    for (const id of ids) {
      if (await env.repo.sessions.findById(tx, id)) alive.push(id);
    }
    return alive;
  }, tenantId);
}

// ---------- senaryolar ----------

const INVALID_PURGE_LIMITS = [0, -1, 1.5] as const;

export const identityRepositoryContract = defineRepositoryContract<IdentityContractEnv>(
  'identity repository',
  {
    // ===== gidiş-dönüş: insert → find aynı şekil =====

    'tenants: insert then findBySlug and findById return the same tenant': async (env) => {
      // Arrange + Act
      const tenant = await seedTenant(env);

      // Assert
      expect({
        bySlug: await env.repo.tenants.findBySlug(env.global, tenant.slug),
        byId: await env.repo.tenants.findById(env.global, tenant.id),
      }).toEqual({ bySlug: tenant, byId: tenant });
    },

    'users: insert then findById returns the same user': async (env) => {
      // Arrange
      await seedTenant(env);

      // Act
      const user = await seedUser(env, 'alice');

      // Assert
      expect(await env.repo.users.findById(env.global, user.id)).toEqual(user);
    },

    'users: findByEmail matches a mixed-case query against the stored lower-case email': async (
      env,
    ) => {
      // Arrange
      await seedTenant(env);
      const user = await seedUser(env, 'alice');

      // Act
      const found = await env.repo.users.findByEmail(env.global, user.email!.toUpperCase());

      // Assert
      expect(found).toEqual(user);
    },

    'users: insertLink then findLink returns the same identity link': async (env) => {
      // Arrange
      await seedTenant(env);
      const user = await seedUser(env, 'alice');
      const ns = contractNamespace(env.tenantId);
      const link: IdentityLink = {
        id: uuidv7(),
        userId: user.id,
        issuer: `https://idp.${ns}.test`,
        subject: `sub-${ns}`,
        email: user.email,
        lastLoginAt: NOW,
        createdAt: NOW,
      };

      // Act
      await env.inTenant((tx) => env.repo.users.insertLink(tx, link));

      // Assert
      expect(await env.repo.users.findLink(env.global, link.issuer, link.subject)).toEqual(link);
    },

    'members: insert then find returns the membership joined with its user': async (env) => {
      // Arrange
      await seedTenant(env);
      const user = await seedUser(env, 'alice');

      // Act
      const membership = await seedMembership(env, user, env.tenantId, { isTenantAdmin: true });

      // Assert — created_at implementasyonun saatinden (A7b S2; DB saati postgres-only blokta)
      expect(await env.inTenant((tx) => env.repo.members.find(tx, user.id))).toEqual({
        ...storedMembership(membership),
        user,
      });
    },

    'groups: insert then findById returns the same group': async (env) => {
      // Arrange
      await seedTenant(env);

      // Act
      const group = await seedGroup(env, 'Backend');

      // Assert
      expect(await env.inTenant((tx) => env.repo.groups.findById(tx, group.id))).toEqual(group);
    },

    // BL-53 (K-17): liste satırı sayım taşımaz — sayfa maliyeti Σ üye olmasın; sayım yalnızca `memberCount` (detay)
    'groups.list: every row is exactly the Group fields plus nameKey (lower(name)) — no memberCount, also for a group with members':
      async (env) => {
        // Arrange — üyeli grup: sayım taşıyan bir implementasyon burada 1 üretirdi
        await seedTenant(env);
        const backend = await seedGroup(env, 'Backend');
        const ops = await seedGroup(env, 'ops');
        const alice = await seedMember(env, 'alice');
        await env.inTenant((tx) =>
          env.repo.groups.addMembers(tx, backend.id, [alice.id], null, NOW),
        );

        // Act
        const rows = await env.inTenant((tx) => env.repo.groups.list(tx, { limit: 10 }));

        // Assert — anahtar kümesi ayrıca: `toEqual` değeri `undefined` olan fazladan anahtarı yakalamaz
        const expectedKeys = [...Object.keys(backend), 'nameKey'].sort();
        expect({ keys: rows.map((row) => Object.keys(row).sort()), rows }).toEqual({
          keys: [expectedKeys, expectedKeys],
          rows: [
            { ...backend, nameKey: 'backend' },
            { ...ops, nameKey: 'ops' },
          ],
        });
      },

    'sessions: insert then findForAuth returns the session with its auth lookup': async (env) => {
      // Arrange
      const tenant = await seedTenant(env);
      const user = await seedMember(env, 'alice');
      const session = sessionRecord(env.tenantId, user.id, {
        method: 'oidc',
        ip: '203.0.113.7',
        lastSeenAt: NOW,
      });

      // Act
      await seedSessions(env, [session]);

      // Assert
      expect(
        await env.inTenant((tx) => env.repo.sessions.findForAuth(tx, session.secretHash)),
      ).toEqual({
        session,
        lookup: {
          membership: { status: 'active', isTenantAdmin: false },
          user: { kind: 'user' },
          tenant: { slug: tenant.slug, deletedAt: null },
        },
      });
    },

    'apiTokens: insert then findForAuth returns the token with its auth lookup': async (env) => {
      // Arrange
      const tenant = await seedTenant(env);
      const user = await seedMember(env, 'alice');
      const token = apiTokenRecord(env.tenantId, user.id, {
        scopes: ['read', 'write'],
        expiresAt: FUTURE,
      });

      // Act
      await seedApiTokens(env, [token]);

      // Assert
      expect(
        await env.inTenant((tx) => env.repo.apiTokens.findForAuth(tx, token.secretHash)),
      ).toEqual({
        token,
        lookup: {
          membership: { status: 'active', isTenantAdmin: false },
          user: { kind: 'user' },
          tenant: { slug: tenant.slug, deletedAt: null },
        },
      });
    },

    // ===== LSP: kısıt/hata eşlemesi (Drizzle translatePgErrors ↔ fake) =====

    'groups.addMembers: a user who is not a tenant member is rejected with ValidationError (FK)':
      async (env) => {
        // Arrange
        await seedTenant(env);
        const group = await seedGroup(env, 'Backend');
        const outsider = await seedUser(env, 'outsider');

        // Act
        const attempt = env.inTenant((tx) =>
          env.repo.groups.addMembers(tx, group.id, [outsider.id], null, NOW),
        );

        // Assert
        await expect(attempt).rejects.toBeInstanceOf(ValidationError);
      },

    'groups.addMembers: when one of several users is not a member, none of them is added (atomic)':
      async (env) => {
        // Arrange — üye önce: kısmi yazım yapan bir implementasyon onu eklemiş olur
        await seedTenant(env);
        const group = await seedGroup(env, 'Backend');
        const member = await seedMember(env, 'alice');
        const outsider = await seedUser(env, 'outsider');

        // Act
        const attempt = env.inTenant((tx) =>
          env.repo.groups.addMembers(tx, group.id, [member.id, outsider.id], null, NOW),
        );

        // Assert
        await expect(attempt).rejects.toThrow();
        expect(await env.inTenant((tx) => env.repo.groups.memberIds(tx, group.id))).toEqual([]);
      },

    'groups.addMembers: a user already in the group is rejected with ConflictError (PK)': async (
      env,
    ) => {
      // Arrange
      await seedTenant(env);
      const group = await seedGroup(env, 'Backend');
      const member = await seedMember(env, 'alice');
      await env.inTenant((tx) => env.repo.groups.addMembers(tx, group.id, [member.id], null, NOW));

      // Act
      const attempt = env.inTenant((tx) =>
        env.repo.groups.addMembers(tx, group.id, [member.id], null, LATER),
      );

      // Assert
      await expect(attempt).rejects.toBeInstanceOf(ConflictError);
    },

    // A7b: eskiden sessiz no-op'tu (grup tekrar okunur, yoksa `return`) → komut 204 + sahte `group_members.changed`
    // yayınlıyordu (E4d). Grup okuması kalkar; FK (tenant_id, group_id) → groups 23503 → kısıt adıyla NotFoundError
    // (HTTP 404 — `requireGroup` ile aynı sözleşme; üye FK'sı 422 kalır), fake aynısı.
    'groups.addMembers: into a group that does not exist in the tenant is rejected with NotFoundError (group FK) and writes nothing':
      async (env) => {
        // Arrange
        await seedTenant(env);
        const member = await seedMember(env, 'alice');
        const missingGroupId = uuidv7();

        // Act
        const attempt = env.inTenant((tx) =>
          env.repo.groups.addMembers(tx, missingGroupId, [member.id], null, NOW),
        );

        // Assert
        await expect(attempt).rejects.toBeInstanceOf(NotFoundError);
        expect(await env.inTenant((tx) => env.repo.groups.groupIdsOf(tx, member.id))).toEqual([]);
      },

    // A7b: başka tenant'ın grubu da "yok" — RLS/forTenant okumasına değil bileşik FK'ya dayanır
    "groups.addMembers: into another tenant's group is rejected with NotFoundError (composite group FK) and writes nothing":
      async (env) => {
        // Arrange
        const tenantB = uuidv7();
        await seedTenant(env);
        await seedTenant(env, tenantB, 'b');
        const groupOfB = await seedGroup(env, 'Backend', tenantB);
        const member = await seedMember(env, 'alice');

        // Act
        const attempt = env.inTenant((tx) =>
          env.repo.groups.addMembers(tx, groupOfB.id, [member.id], null, NOW),
        );

        // Assert
        await expect(attempt).rejects.toBeInstanceOf(NotFoundError);
        expect(
          await env.inTenant((tx) => env.repo.groups.memberCount(tx, groupOfB.id), tenantB),
        ).toBe(0);
      },

    "groups.update: renaming to another group's name in a different case is rejected with ConflictError and the name is kept":
      async (env) => {
        // Arrange
        await seedTenant(env);
        await seedGroup(env, 'Backend');
        const frontend = await seedGroup(env, 'Frontend');

        // Act
        const attempt = env.inTenant((tx) =>
          env.repo.groups.update(tx, frontend.id, { name: 'BACKEND', updatedAt: LATER }),
        );

        // Assert
        await expect(attempt).rejects.toBeInstanceOf(ConflictError);
        expect(await env.inTenant((tx) => env.repo.groups.findById(tx, frontend.id))).toEqual(
          frontend,
        );
      },

    'groups.update: renaming a group to its own name in a different case is allowed': async (
      env,
    ) => {
      // Arrange
      await seedTenant(env);
      const group = await seedGroup(env, 'Backend');

      // Act
      const updated = await env.inTenant((tx) =>
        env.repo.groups.update(tx, group.id, { name: 'BACKEND', updatedAt: LATER }),
      );

      // Assert
      expect(updated).toEqual({ ...group, name: 'BACKEND', updatedAt: LATER });
    },

    'members.insert: a user that does not exist is rejected with ValidationError (FK)': async (
      env,
    ) => {
      // Arrange
      await seedTenant(env);
      const ghostUserId = uuidv7();

      // Act
      const attempt = env.inTenant((tx) =>
        env.repo.members.insert(tx, membershipRecord(env.tenantId, ghostUserId)),
      );

      // Assert
      await expect(attempt).rejects.toBeInstanceOf(ValidationError);
    },

    'members.insert: the same membership twice is rejected with ConflictError (PK)': async (
      env,
    ) => {
      // Arrange
      await seedTenant(env);
      const user = await seedMember(env, 'alice');

      // Act
      const attempt = env.inTenant((tx) =>
        env.repo.members.insert(tx, membershipRecord(env.tenantId, user.id)),
      );

      // Assert
      await expect(attempt).rejects.toBeInstanceOf(ConflictError);
    },

    'sessions.insert: a user without membership in the tenant is rejected with ValidationError (FK)':
      async (env) => {
        // Arrange
        await seedTenant(env);
        const outsider = await seedUser(env, 'outsider');

        // Act
        const attempt = env.inTenant((tx) =>
          env.repo.sessions.insert(tx, sessionRecord(env.tenantId, outsider.id)),
        );

        // Assert
        await expect(attempt).rejects.toBeInstanceOf(ValidationError);
      },

    'sessions.insert: the same secretHash twice in one tenant is rejected with ConflictError (sessions_secret)':
      async (env) => {
        // Arrange
        await seedTenant(env);
        const user = await seedMember(env, 'alice');
        const first = sessionRecord(env.tenantId, user.id);
        await seedSessions(env, [first]);

        // Act
        const attempt = env.inTenant((tx) =>
          env.repo.sessions.insert(
            tx,
            sessionRecord(env.tenantId, user.id, { secretHash: first.secretHash }),
          ),
        );

        // Assert
        await expect(attempt).rejects.toBeInstanceOf(ConflictError);
      },

    'sessions.insert: the same secretHash in another tenant is allowed and resolves per tenant':
      async (env) => {
        // Arrange — aynı kullanıcı iki tenant'ta üye
        const tenantB = uuidv7();
        await seedTenant(env);
        await seedTenant(env, tenantB, 'b');
        const user = await seedMember(env, 'alice');
        await seedMembership(env, user, tenantB);
        const inA = sessionRecord(env.tenantId, user.id);
        await seedSessions(env, [inA]);
        const inB = sessionRecord(tenantB, user.id, { secretHash: inA.secretHash });

        // Act
        await seedSessions(env, [inB], tenantB);

        // Assert
        const found = await env.inTenant(
          (tx) => env.repo.sessions.findForAuth(tx, inA.secretHash),
          tenantB,
        );
        expect(found?.session).toEqual(inB);
      },

    'apiTokens.insert: a user without membership in the tenant is rejected with ValidationError (FK)':
      async (env) => {
        // Arrange
        await seedTenant(env);
        const outsider = await seedUser(env, 'outsider');

        // Act
        const attempt = env.inTenant((tx) =>
          env.repo.apiTokens.insert(tx, apiTokenRecord(env.tenantId, outsider.id)),
        );

        // Assert
        await expect(attempt).rejects.toBeInstanceOf(ValidationError);
      },

    'apiTokens.insert: the same secretHash twice in one tenant is rejected with ConflictError (api_tokens_secret)':
      async (env) => {
        // Arrange
        await seedTenant(env);
        const user = await seedMember(env, 'alice');
        const first = apiTokenRecord(env.tenantId, user.id);
        await seedApiTokens(env, [first]);

        // Act
        const attempt = env.inTenant((tx) =>
          env.repo.apiTokens.insert(
            tx,
            apiTokenRecord(env.tenantId, user.id, { secretHash: first.secretHash }),
          ),
        );

        // Assert
        await expect(attempt).rejects.toBeInstanceOf(ConflictError);
      },

    'apiTokens.insert: the same secretHash in another tenant is allowed and resolves per tenant':
      async (env) => {
        // Arrange
        const tenantB = uuidv7();
        await seedTenant(env);
        await seedTenant(env, tenantB, 'b');
        const user = await seedMember(env, 'alice');
        await seedMembership(env, user, tenantB);
        const inA = apiTokenRecord(env.tenantId, user.id);
        await seedApiTokens(env, [inA]);
        const inB = apiTokenRecord(tenantB, user.id, { secretHash: inA.secretHash });

        // Act
        await seedApiTokens(env, [inB], tenantB);

        // Assert
        const found = await env.inTenant(
          (tx) => env.repo.apiTokens.findForAuth(tx, inA.secretHash),
          tenantB,
        );
        expect(found?.token).toEqual(inB);
      },

    // ===== taşınan: sessions.purgeBatch (BL-49) + apiTokens.listForUser (BL-48) =====

    'sessions.purgeBatch: deletes expired rows and rows revoked before the cutoff; recently revoked, soon-expiring and live rows survive':
      async (env) => {
        // Arrange
        await seedTenant(env);
        const user = await seedMember(env, 'alice');
        const expired = sessionRecord(env.tenantId, user.id, { expiresAt: OLDER });
        const revokedOld = sessionRecord(env.tenantId, user.id, { revokedAt: OLDER });
        const revokedRecently = sessionRecord(env.tenantId, user.id, { revokedAt: NEWER });
        const expiringSoon = sessionRecord(env.tenantId, user.id, { expiresAt: NEWER });
        const live = sessionRecord(env.tenantId, user.id);
        const all = [expired, revokedOld, revokedRecently, expiringSoon, live];
        await seedSessions(env, all);

        // Act
        const result = await env.inTenant((tx) => env.repo.sessions.purgeBatch(tx, BEFORE, 100));

        // Assert
        expect({
          ...result,
          remaining: await survivingSessionIds(
            env,
            all.map((s) => s.id),
          ),
        }).toEqual({
          deleted: 2,
          done: true,
          remaining: [revokedRecently.id, expiringSoon.id, live.id],
        });
      },

    'sessions.purgeBatch: with limit 10 drains 25 eligible rows over rounds and only the last round reports done':
      async (env) => {
        // Arrange
        await seedTenant(env);
        const user = await seedMember(env, 'alice');
        const rows = Array.from({ length: 25 }, () =>
          sessionRecord(env.tenantId, user.id, { expiresAt: OLDER }),
        );
        await seedSessions(env, rows);

        // Act — döngü çağıranda (job); tur başına ayrı tx
        const rounds: Array<{ deleted: number; done: boolean }> = [];
        for (let i = 0; i < 10; i += 1) {
          const round = await env.inTenant((tx) => env.repo.sessions.purgeBatch(tx, BEFORE, 10));
          rounds.push(round);
          if (round.done) break;
        }

        // Assert
        expect({
          deleted: rounds.map((r) => r.deleted),
          done: rounds.map((r) => r.done),
          remaining: await survivingSessionIds(
            env,
            rows.map((s) => s.id),
          ),
        }).toEqual({ deleted: [10, 10, 5], done: [false, false, true], remaining: [] });
      },

    'sessions.purgeBatch: a row that is both expired and revoked is deleted and counted once':
      async (env) => {
        // Arrange
        await seedTenant(env);
        const user = await seedMember(env, 'alice');
        const both = sessionRecord(env.tenantId, user.id, { expiresAt: OLDER, revokedAt: OLDER });
        const expiredOnly = sessionRecord(env.tenantId, user.id, { expiresAt: OLDER });
        await seedSessions(env, [both, expiredOnly]);

        // Act
        const result = await env.inTenant((tx) => env.repo.sessions.purgeBatch(tx, BEFORE, 10));

        // Assert
        expect({
          ...result,
          remaining: await survivingSessionIds(env, [both.id, expiredOnly.id]),
        }).toEqual({ deleted: 2, done: true, remaining: [] });
      },

    "sessions.purgeBatch: never deletes or counts another tenant's sessions": async (env) => {
      // Arrange
      const tenantB = uuidv7();
      await seedTenant(env);
      await seedTenant(env, tenantB, 'b');
      const alice = await seedMember(env, 'alice');
      const bob = await seedMember(env, 'bob', tenantB);
      await seedSessions(env, [sessionRecord(env.tenantId, alice.id, { expiresAt: OLDER })]);
      const rowsOfB = [
        sessionRecord(tenantB, bob.id, { expiresAt: OLDER }),
        sessionRecord(tenantB, bob.id, { revokedAt: OLDER }),
      ];
      await seedSessions(env, rowsOfB, tenantB);

      // Act
      const result = await env.inTenant((tx) => env.repo.sessions.purgeBatch(tx, BEFORE, 10));

      // Assert
      expect({
        deleted: result.deleted,
        remainingInB: await survivingSessionIds(
          env,
          rowsOfB.map((s) => s.id),
          tenantB,
        ),
      }).toEqual({ deleted: 1, remainingInB: rowsOfB.map((s) => s.id) });
    },

    ...Object.fromEntries(
      INVALID_PURGE_LIMITS.map((limit) => [
        `sessions.purgeBatch: limit ${limit} is rejected with ValidationError before deleting anything (0 → LIMIT 0 → never done)`,
        async (env: IdentityContractEnv) => {
          // Arrange
          await seedTenant(env);
          const user = await seedMember(env, 'alice');
          const expired = sessionRecord(env.tenantId, user.id, { expiresAt: OLDER });
          await seedSessions(env, [expired]);

          // Act
          const attempt = env.inTenant((tx) => env.repo.sessions.purgeBatch(tx, BEFORE, limit));

          // Assert
          await expect(attempt).rejects.toBeInstanceOf(ValidationError);
          expect(await survivingSessionIds(env, [expired.id])).toEqual([expired.id]);
        },
      ]),
    ),

    'apiTokens.listForUser: returns only active tokens, newest first': async (env) => {
      // Arrange — a1 en eski … a5 en yeni; r2 ve r4 iptal edilmiş
      await seedTenant(env);
      const user = await seedMember(env, 'alice');
      const at = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);
      await seedApiTokens(env, [
        apiTokenRecord(env.tenantId, user.id, { name: 'a1', createdAt: at(50) }),
        apiTokenRecord(env.tenantId, user.id, { name: 'r2', createdAt: at(40), revokedAt: NOW }),
        apiTokenRecord(env.tenantId, user.id, { name: 'a3', createdAt: at(30) }),
        apiTokenRecord(env.tenantId, user.id, { name: 'r4', createdAt: at(20), revokedAt: NOW }),
        apiTokenRecord(env.tenantId, user.id, { name: 'a5', createdAt: at(10) }),
      ]);

      // Act
      const listed = await env.inTenant((tx) => env.repo.apiTokens.listForUser(tx, user.id));

      // Assert
      expect(listed.map((token) => token.name)).toEqual(['a5', 'a3', 'a1']);
    },

    // ===== BL-55 (K-05): davetli satırın gerçek adı aranamaz =====

    'members.list: q never matches an invited row by its real name; only by email when searchEmail':
      async (env) => {
        // Arrange — davetli: global users'ta gerçek adı olan kullanıcı; aktif: aynı sözcüğü adında taşıyan üye.
        await seedTenant(env);
        const ns = contractNamespace(env.tenantId);
        const invitee: User = { ...userRecord(ns, 'zed'), name: 'Hidden Person' };
        const active: User = { ...userRecord(ns, 'ann'), name: 'Hidden Ann' };
        await env.inTenant((tx) => env.repo.users.insert(tx, invitee));
        await env.inTenant((tx) => env.repo.users.insert(tx, active));
        await seedMembership(env, invitee, env.tenantId, { status: 'invited', joinedAt: null });
        await seedMembership(env, active);
        const search = (q: string, searchEmail: boolean) =>
          env.inTenant(async (tx) =>
            (await env.repo.members.list(tx, { q, searchEmail, limit: 10 })).map((m) => m.userId),
          );

        // Act
        const result = {
          nameWithoutEmail: await search('Hidden', false),
          nameWithEmail: await search('Hidden', true),
          localPartWithoutEmail: await search('zed', false),
          localPartWithEmail: await search('zed', true),
          // ILIKE: e-posta araması da büyük/küçük harf duyarsız (fake ↔ PG aynı sözleşme)
          upperLocalPartWithEmail: await search('ZED', true),
        };

        // Assert
        expect(result).toEqual({
          nameWithoutEmail: [active.id],
          nameWithEmail: [active.id],
          localPartWithoutEmail: [],
          localPartWithEmail: [invitee.id],
          upperLocalPartWithEmail: [invitee.id],
        });
      },

    // fake ↔ PG: PG `ILIKE` saklanan e-postanın harfine bakmaz; fake e-postayı küçültmeden `includes` yapar. DB'de
    // küçük harf CHECK'i yok (yalnızca `users_email` lower() index'i) → karışık harfli e-posta yazılabilir.
    'members.list: searchEmail matches a stored mixed-case e-mail case-insensitively': async (
      env,
    ) => {
      // Arrange
      await seedTenant(env);
      const ns = contractNamespace(env.tenantId);
      const user: User = { ...userRecord(ns, 'zed'), email: `Zed@${ns}.test` };
      await env.inTenant((tx) => env.repo.users.insert(tx, user));
      await seedMembership(env, user);

      // Act
      const found = await env.inTenant(async (tx) =>
        (await env.repo.members.list(tx, { q: 'zed@', searchEmail: true, limit: 10 })).map(
          (m) => m.userId,
        ),
      );

      // Assert
      expect(found).toEqual([user.id]);
    },

    // ===== BG-44: görüntü verisi tenant bağlamında (global users okuması kalkar) =====

    "members.findManyByUserIds: returns this tenant's memberships (every status) joined with the user; another tenant's user and unknown ids are absent":
      async (env) => {
        // Arrange
        const tenantB = uuidv7();
        await seedTenant(env);
        await seedTenant(env, tenantB, 'b');
        const active = await seedUser(env, 'ann');
        const invited = await seedUser(env, 'zed');
        const suspended = await seedUser(env, 'sam');
        const activeRow = await seedMembership(env, active);
        const invitedRow = await seedMembership(env, invited, env.tenantId, {
          status: 'invited',
          joinedAt: null,
        });
        const suspendedRow = await seedMembership(env, suspended, env.tenantId, {
          status: 'suspended',
          suspendedAt: NOW,
        });
        const outsider = await seedMember(env, 'carol', tenantB);
        const unknownId = uuidv7();

        // Act
        const rows = await env.inTenant((tx) =>
          env.repo.members.findManyByUserIds(tx, [
            active.id,
            invited.id,
            suspended.id,
            outsider.id,
            unknownId,
          ]),
        );

        // Assert — sıra sözleşmenin parçası değil; created_at implementasyonun saatinden (A7b S2)
        expect([...rows].sort((a, b) => (a.userId < b.userId ? -1 : 1))).toEqual([
          { ...storedMembership(activeRow), user: active },
          { ...storedMembership(invitedRow), user: invited },
          { ...storedMembership(suspendedRow), user: suspended },
        ]);
      },

    'members.findManyByUserIds: an empty id list returns []': async (env) => {
      // Arrange
      await seedTenant(env);
      await seedMember(env, 'ann');

      // Act
      const rows = await env.inTenant((tx) => env.repo.members.findManyByUserIds(tx, []));

      // Assert
      expect(rows).toEqual([]);
    },

    // ===== BL-51: sayım ve üyelik denetimi için ≤ 10 000 uuid'lik `memberIds` çekilmez (count(*) / PK) =====

    'groups.memberCount: a group without members counts 0': async (env) => {
      // Arrange
      await seedTenant(env);
      const group = await seedGroup(env, 'Backend');

      // Act
      const count = await env.inTenant((tx) => env.repo.groups.memberCount(tx, group.id));

      // Assert
      expect(count).toBe(0);
    },

    'groups.memberCount: counts the N members of the group and none of the members of another group in the tenant':
      async (env) => {
        // Arrange — alice iki grupta; dave yalnızca frontend'de
        await seedTenant(env);
        const backend = await seedGroup(env, 'Backend');
        const frontend = await seedGroup(env, 'Frontend');
        const alice = await seedMember(env, 'alice');
        const bob = await seedMember(env, 'bob');
        const carol = await seedMember(env, 'carol');
        const dave = await seedMember(env, 'dave');
        await env.inTenant((tx) =>
          env.repo.groups.addMembers(tx, backend.id, [alice.id, bob.id, carol.id], null, NOW),
        );
        await env.inTenant((tx) =>
          env.repo.groups.addMembers(tx, frontend.id, [alice.id, dave.id], null, NOW),
        );

        // Act
        const counts = await env.inTenant(async (tx) => ({
          backend: await env.repo.groups.memberCount(tx, backend.id),
          frontend: await env.repo.groups.memberCount(tx, frontend.id),
        }));

        // Assert
        expect(counts).toEqual({ backend: 3, frontend: 2 });
      },

    "groups.memberCount: tenant B's handle with tenant A's group id counts 0 while tenant A counts its member":
      async (env) => {
        // Arrange
        const tenantB = uuidv7();
        await seedTenant(env);
        await seedTenant(env, tenantB, 'b');
        const group = await seedGroup(env, 'Backend');
        const alice = await seedMember(env, 'alice');
        await env.inTenant((tx) => env.repo.groups.addMembers(tx, group.id, [alice.id], null, NOW));

        // Act
        const counts = {
          inA: await env.inTenant((tx) => env.repo.groups.memberCount(tx, group.id)),
          inB: await env.inTenant((tx) => env.repo.groups.memberCount(tx, group.id), tenantB),
        };

        // Assert — A'daki 1, B'deki 0'ın yokluktan değil izolasyondan geldiğini gösterir
        expect(counts).toEqual({ inA: 1, inB: 0 });
      },

    'groups.isMember: a member of the group is true and a tenant member outside the group is false':
      async (env) => {
        // Arrange
        await seedTenant(env);
        const group = await seedGroup(env, 'Backend');
        const alice = await seedMember(env, 'alice');
        const bob = await seedMember(env, 'bob');
        await env.inTenant((tx) => env.repo.groups.addMembers(tx, group.id, [alice.id], null, NOW));

        // Act
        const membership = await env.inTenant(async (tx) => ({
          member: await env.repo.groups.isMember(tx, group.id, alice.id),
          outsider: await env.repo.groups.isMember(tx, group.id, bob.id),
        }));

        // Assert
        expect(membership).toEqual({ member: true, outsider: false });
      },

    'groups.isMember: a member of another group in the tenant is not a member of this group':
      async (env) => {
        // Arrange
        await seedTenant(env);
        const backend = await seedGroup(env, 'Backend');
        const frontend = await seedGroup(env, 'Frontend');
        const alice = await seedMember(env, 'alice');
        const bob = await seedMember(env, 'bob');
        await env.inTenant((tx) =>
          env.repo.groups.addMembers(tx, backend.id, [alice.id], null, NOW),
        );
        await env.inTenant((tx) =>
          env.repo.groups.addMembers(tx, frontend.id, [bob.id], null, NOW),
        );

        // Act
        const membership = await env.inTenant(async (tx) => ({
          inBackend: await env.repo.groups.isMember(tx, backend.id, bob.id),
          inFrontend: await env.repo.groups.isMember(tx, frontend.id, bob.id),
        }));

        // Assert
        expect(membership).toEqual({ inBackend: false, inFrontend: true });
      },

    "groups.isMember: tenant B's handle with tenant A's group and member ids is false while tenant A sees the member":
      async (env) => {
        // Arrange
        const tenantB = uuidv7();
        await seedTenant(env);
        await seedTenant(env, tenantB, 'b');
        const group = await seedGroup(env, 'Backend');
        const alice = await seedMember(env, 'alice');
        await env.inTenant((tx) => env.repo.groups.addMembers(tx, group.id, [alice.id], null, NOW));

        // Act
        const membership = {
          inA: await env.inTenant((tx) => env.repo.groups.isMember(tx, group.id, alice.id)),
          inB: await env.inTenant(
            (tx) => env.repo.groups.isMember(tx, group.id, alice.id),
            tenantB,
          ),
        };

        // Assert
        expect(membership).toEqual({ inA: true, inB: false });
      },

    // ===== uuid harf duyarsızlığı (A6a · BG-37): Postgres `uuid` harf duyarsız; fake aynısını yapmalı =====

    'members.find with the UPPER-case user id returns the same membership as the lower-case id (BG-37)':
      async (env) => {
        // Arrange
        await seedTenant(env);
        const user = await seedUser(env, 'alice');
        const membership = await seedMembership(env, user);

        // Act
        const found = await env.inTenant(async (tx) => ({
          lower: await env.repo.members.find(tx, user.id),
          upper: await env.repo.members.find(tx, user.id.toUpperCase()),
        }));

        // Assert — created_at implementasyonun saatinden (A7b S2); iki okuma aynı satır
        const expected = { ...storedMembership(membership), user };
        expect(found).toEqual({ lower: expected, upper: expected });
        expect(found.upper?.createdAt).toEqual(found.lower?.createdAt);
      },

    'groups.findById with the UPPER-case id returns the same group as the lower-case id (BG-37)':
      async (env) => {
        // Arrange
        await seedTenant(env);
        const group = await seedGroup(env, 'Backend');

        // Act
        const found = await env.inTenant(async (tx) => ({
          lower: await env.repo.groups.findById(tx, group.id),
          upper: await env.repo.groups.findById(tx, group.id.toUpperCase()),
        }));

        // Assert
        expect(found).toEqual({ lower: group, upper: group });
      },

    'groups.memberIds with the UPPER-case group id returns the same member ids (BG-37)': async (
      env,
    ) => {
      // Arrange
      await seedTenant(env);
      const group = await seedGroup(env, 'Backend');
      const member = await seedMember(env, 'alice');
      await env.inTenant((tx) => env.repo.groups.addMembers(tx, group.id, [member.id], null, NOW));

      // Act
      const found = await env.inTenant(async (tx) => ({
        lower: await env.repo.groups.memberIds(tx, group.id),
        upper: await env.repo.groups.memberIds(tx, group.id.toUpperCase()),
      }));

      // Assert
      expect(found).toEqual({ lower: [member.id], upper: [member.id] });
    },

    'groups.memberCount with the UPPER-case group id returns the same count (BG-37)': async (
      env,
    ) => {
      // Arrange
      await seedTenant(env);
      const group = await seedGroup(env, 'Backend');
      const alice = await seedMember(env, 'alice');
      const bob = await seedMember(env, 'bob');
      await env.inTenant((tx) =>
        env.repo.groups.addMembers(tx, group.id, [alice.id, bob.id], null, NOW),
      );

      // Act
      const found = await env.inTenant(async (tx) => ({
        lower: await env.repo.groups.memberCount(tx, group.id),
        upper: await env.repo.groups.memberCount(tx, group.id.toUpperCase()),
      }));

      // Assert
      expect(found).toEqual({ lower: 2, upper: 2 });
    },

    'groups.isMember with the UPPER-case group and user ids is true like the lower-case ids (BG-37)':
      async (env) => {
        // Arrange
        await seedTenant(env);
        const group = await seedGroup(env, 'Backend');
        const member = await seedMember(env, 'alice');
        await env.inTenant((tx) =>
          env.repo.groups.addMembers(tx, group.id, [member.id], null, NOW),
        );

        // Act
        const found = await env.inTenant(async (tx) => ({
          lower: await env.repo.groups.isMember(tx, group.id, member.id),
          upper: await env.repo.groups.isMember(
            tx,
            group.id.toUpperCase(),
            member.id.toUpperCase(),
          ),
        }));

        // Assert
        expect(found).toEqual({ lower: true, upper: true });
      },

    'groups.groupIdsOf with the UPPER-case user id returns the same group ids (BG-37)': async (
      env,
    ) => {
      // Arrange
      await seedTenant(env);
      const group = await seedGroup(env, 'Backend');
      const member = await seedMember(env, 'alice');
      await env.inTenant((tx) => env.repo.groups.addMembers(tx, group.id, [member.id], null, NOW));

      // Act
      const found = await env.inTenant(async (tx) => ({
        lower: await env.repo.groups.groupIdsOf(tx, member.id),
        upper: await env.repo.groups.groupIdsOf(tx, member.id.toUpperCase()),
      }));

      // Assert
      expect(found).toEqual({ lower: [group.id], upper: [group.id] });
    },

    // BL-196: harf duyarsızlığı yalnızca `uuid` sütunları için — `text` sütunları (IdP subject) PG'de harfini korur
    'users: an uuid-shaped UPPER-case IdP subject is stored verbatim and looked up case-sensitively (BL-196)':
      async (env) => {
        // Arrange
        await seedTenant(env);
        const user = await seedUser(env, 'alice');
        const ns = contractNamespace(env.tenantId);
        const subject = uuidv7().toUpperCase();
        const link: IdentityLink = {
          id: uuidv7(),
          userId: user.id,
          issuer: `https://idp.${ns}.test`,
          subject,
          email: user.email,
          lastLoginAt: NOW,
          createdAt: NOW,
        };
        await env.inTenant((tx) => env.repo.users.insertLink(tx, link));

        // Act
        const found = {
          exact: await env.repo.users.findLink(env.global, link.issuer, subject),
          lower: await env.repo.users.findLink(env.global, link.issuer, subject.toLowerCase()),
        };

        // Assert
        expect(found).toEqual({ exact: link, lower: null });
      },

    // ===== A7b · BL-52: toplu üyelik durumu (`members.states`) — users join'siz, ORDER BY user_id =====

    "members.states: returns this tenant's memberships of every status as { userId, status, isTenantAdmin, since, sinceExact } ordered by user_id; another tenant's member and unknown ids are absent":
      async (env) => {
        // Arrange
        const tenantB = uuidv7();
        await seedTenant(env);
        await seedTenant(env, tenantB, 'b');
        const active = await seedUser(env, 'ann');
        const invited = await seedUser(env, 'zed');
        const suspended = await seedUser(env, 'sam');
        await seedMembership(env, active, env.tenantId, { isTenantAdmin: true });
        await seedMembership(env, invited, env.tenantId, { status: 'invited', joinedAt: null });
        await seedMembership(env, suspended, env.tenantId, {
          status: 'suspended',
          suspendedAt: NOW,
        });
        const outsider = await seedMember(env, 'carol', tenantB);
        const unknownId = uuidv7();
        // `since` = üyeliğin created_at'i; implementasyonun saati (A7b S2) → aynı satırın `find` okumasıyla karşılaştırılır
        const createdAtOf = await env.inTenant(async (tx) => {
          const map = new Map<string, Date>();
          for (const user of [active, invited, suspended]) {
            const found = await env.repo.members.find(tx, user.id);
            if (found) map.set(user.id, found.createdAt);
          }
          return map;
        });

        // Act — girdi sırası user_id sırasından farklı: ORDER BY user_id ayrıca görünür
        const rows = await env.inTenant((tx) =>
          env.repo.members.states(tx, [
            suspended.id,
            outsider.id,
            unknownId,
            invited.id,
            active.id,
          ]),
        );

        // Assert
        const expected = [
          { userId: active.id, status: 'active', isTenantAdmin: true },
          { userId: invited.id, status: 'invited', isTenantAdmin: false },
          { userId: suspended.id, status: 'suspended', isTenantAdmin: false },
        ]
          .map((row) => ({
            ...row,
            since: createdAtOf.get(row.userId),
            sinceExact: expect.any(String) as unknown as string,
          }))
          .sort((a, b) => byCodeUnit(a.userId, b.userId));
        expect(rows).toEqual(expected);
        // `sinceExact` (µs DB metni, S2 (a)) aynı ana karşılık gelir — ms'e kırpılmış `since` ile tutarlı
        expect(rows.map((row) => Math.floor(new Date(row.sinceExact).getTime()))).toEqual(
          rows.map((row) => row.since.getTime()),
        );
      },

    'members.states: each row carries exactly userId, status, isTenantAdmin, since and sinceExact (no joined user, no other membership fields)':
      async (env) => {
        // Arrange
        await seedTenant(env);
        const alice = await seedMember(env, 'alice');

        // Act
        const rows = await env.inTenant((tx) => env.repo.members.states(tx, [alice.id]));

        // Assert — `toEqual` değeri undefined olan fazladan anahtarı yakalamaz; anahtar kümesi ayrıca
        expect(rows.map((row) => Object.keys(row).sort())).toEqual([
          ['isTenantAdmin', 'since', 'sinceExact', 'status', 'userId'],
        ]);
      },

    'members.states: an empty id list returns []': async (env) => {
      // Arrange
      await seedTenant(env);
      await seedMember(env, 'ann');

      // Act
      const rows = await env.inTenant((tx) => env.repo.members.states(tx, []));

      // Assert
      expect(rows).toEqual([]);
    },

    'members.states: UPPER-case and repeated ids return one row per member with the canonical lower-case userId':
      async (env) => {
        // Arrange
        await seedTenant(env);
        const alice = await seedMember(env, 'alice');

        // Act
        const rows = await env.inTenant((tx) =>
          env.repo.members.states(tx, [alice.id.toUpperCase(), alice.id, alice.id.toUpperCase()]),
        );

        // Assert
        expect(rows.map((row) => row.userId)).toEqual([alice.id]);
      },

    "members.states with { lock: 'key_share' } returns the same rows as without a lock": async (
      env,
    ) => {
      // Arrange
      await seedTenant(env);
      const alice = await seedMember(env, 'alice');
      const bob = await seedUser(env, 'bob');
      await seedMembership(env, bob, env.tenantId, { status: 'suspended', suspendedAt: NOW });

      // Act
      const read = await env.inTenant(async (tx) => ({
        plain: await env.repo.members.states(tx, [bob.id, alice.id]),
        locked: await env.repo.members.states(tx, [bob.id, alice.id], { lock: 'key_share' }),
      }));

      // Assert
      expect(read.locked).toEqual(read.plain);
      expect(read.locked.map((row) => row.userId)).toEqual([alice.id, bob.id].sort(byCodeUnit));
    },

    "members.find with { lock: 'update' } returns the same membership as the unlocked read; a missing member is null":
      async (env) => {
        // Arrange
        await seedTenant(env);
        const alice = await seedMember(env, 'alice');
        const ghostId = uuidv7();

        // Act
        const read = await env.inTenant(async (tx) => ({
          plain: await env.repo.members.find(tx, alice.id),
          locked: await env.repo.members.find(tx, alice.id, { lock: 'update' }),
          missing: await env.repo.members.find(tx, ghostId, { lock: 'update' }),
        }));

        // Assert
        expect(read.plain).not.toBeNull();
        expect(read).toEqual({ plain: read.plain, locked: read.plain, missing: null });
      },

    // ===== A7b · BL-52: toplu grup varlığı (`groups.existingIds`) =====

    "groups.existingIds: returns this tenant's existing group ids ordered by id; another tenant's group and unknown ids are absent":
      async (env) => {
        // Arrange
        const tenantB = uuidv7();
        await seedTenant(env);
        await seedTenant(env, tenantB, 'b');
        const backend = await seedGroup(env, 'Backend');
        const ops = await seedGroup(env, 'Ops');
        const groupOfB = await seedGroup(env, 'Backend', tenantB);
        const unknownId = uuidv7();

        // Act
        const ids = await env.inTenant((tx) =>
          env.repo.groups.existingIds(tx, [ops.id, groupOfB.id, unknownId, backend.id]),
        );

        // Assert
        expect(ids).toEqual([backend.id, ops.id].sort(byCodeUnit));
      },

    'groups.existingIds: an empty id list returns []': async (env) => {
      // Arrange
      await seedTenant(env);
      await seedGroup(env, 'Backend');

      // Act
      const ids = await env.inTenant((tx) => env.repo.groups.existingIds(tx, []));

      // Assert
      expect(ids).toEqual([]);
    },

    'groups.existingIds: UPPER-case and repeated ids return the canonical lower-case id once':
      async (env) => {
        // Arrange
        await seedTenant(env);
        const backend = await seedGroup(env, 'Backend');

        // Act
        const ids = await env.inTenant((tx) =>
          env.repo.groups.existingIds(tx, [backend.id.toUpperCase(), backend.id]),
        );

        // Assert
        expect(ids).toEqual([backend.id]);
      },

    "groups.existingIds with { lock: 'key_share' } returns the same ids as without a lock": async (
      env,
    ) => {
      // Arrange
      await seedTenant(env);
      const backend = await seedGroup(env, 'Backend');
      const ops = await seedGroup(env, 'Ops');

      // Act
      const read = await env.inTenant(async (tx) => ({
        plain: await env.repo.groups.existingIds(tx, [ops.id, backend.id]),
        locked: await env.repo.groups.existingIds(tx, [ops.id, backend.id], { lock: 'key_share' }),
      }));

      // Assert
      expect(read).toEqual({
        plain: [backend.id, ops.id].sort(byCodeUnit),
        locked: [backend.id, ops.id].sort(byCodeUnit),
      });
    },

    // ===== A7b · S4: `group.deleted` için sınırlı üye okuması (`memberIds` limit) =====

    'groups.memberIds with { limit: 2 } on a 3-member group returns the first 2 user ids in user_id order':
      async (env) => {
        // Arrange — ekleme sırası user_id sırasından farklı
        await seedTenant(env);
        const group = await seedGroup(env, 'Backend');
        const users = [
          await seedMember(env, 'ann'),
          await seedMember(env, 'bob'),
          await seedMember(env, 'cem'),
        ];
        const sorted = users.map((u) => u.id).sort(byCodeUnit);
        await env.inTenant((tx) =>
          env.repo.groups.addMembers(tx, group.id, [sorted[2]!, sorted[0]!, sorted[1]!], null, NOW),
        );

        // Act
        const ids = await env.inTenant((tx) =>
          env.repo.groups.memberIds(tx, group.id, { limit: 2 }),
        );

        // Assert
        expect(ids).toEqual(sorted.slice(0, 2));
      },

    'groups.memberIds without a limit, or with a limit above the member count, returns every member in user_id order':
      async (env) => {
        // Arrange
        await seedTenant(env);
        const group = await seedGroup(env, 'Backend');
        const users = [
          await seedMember(env, 'ann'),
          await seedMember(env, 'bob'),
          await seedMember(env, 'cem'),
        ];
        const sorted = users.map((u) => u.id).sort(byCodeUnit);
        await env.inTenant((tx) =>
          env.repo.groups.addMembers(tx, group.id, [sorted[1]!, sorted[2]!, sorted[0]!], null, NOW),
        );

        // Act
        const read = await env.inTenant(async (tx) => ({
          unlimited: await env.repo.groups.memberIds(tx, group.id),
          above: await env.repo.groups.memberIds(tx, group.id, { limit: 4 }),
          exact: await env.repo.groups.memberIds(tx, group.id, { limit: 3 }),
        }));

        // Assert
        expect(read).toEqual({ unlimited: sorted, above: sorted, exact: sorted });
      },

    // ===== A7b · BG-77 / BL-198: kilitli grup okuması kilitsizle aynı sonucu verir =====

    "groups.findById with { lock: 'update' } and { lock: 'no_key_update' } returns the same group as the unlocked read; a missing group is null":
      async (env) => {
        // Arrange
        await seedTenant(env);
        const group = await seedGroup(env, 'Backend');
        const missingId = uuidv7();

        // Act
        const read = await env.inTenant(async (tx) => ({
          plain: await env.repo.groups.findById(tx, group.id),
          forUpdate: await env.repo.groups.findById(tx, group.id, { lock: 'update' }),
          noKeyUpdate: await env.repo.groups.findById(tx, group.id, { lock: 'no_key_update' }),
          missing: await env.repo.groups.findById(tx, missingId, { lock: 'no_key_update' }),
        }));

        // Assert
        expect(read).toEqual({ plain: group, forUpdate: group, noKeyUpdate: group, missing: null });
      },
  },
);
