import { asDbInstant, uuidv7 } from '@orbit/core';
import { renderRlsTemplate } from '@orbit/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness } from './harness.js';

/**
 * BL-94 / K-03 — authz repository'sinde tenant izolasyonu İKİ bağımsız hat: RLS + açık `forTenant(T, ctx.tx)`
 * filtresi (BL-54'ün authz örneği). İkinci hattı kanıtlamak için RLS test DB'sinde GEÇİCİ düşürülür: migrator
 * (tablo sahibi) `ALTER POLICY tenant_isolation … USING (true) WITH CHECK (true)`; `afterAll` kanonik ifadeyi
 * (rls.sql → renderRlsTemplate) geri yazar ve doğrular.
 *
 * DB izolasyonu: paylaşılan `orbit_test_authz`. Gerekçe: `vitest.int.config.ts` `fileParallelism: false` (dosyalar
 * sıralı; bu DB'yi başka paket kullanmaz); çökme durumunda global-setup DB'yi her koşuda sıfırdan kurar.
 *
 * Senaryo: saldırgan tenant A'nın tutamağı (`{ tx, tenantId: A }`) + kurban tenant B'nin id'leri. Her test kendi
 * A/B tenant'larını üretir; B verisi orbit_app ile `db.tenant(B)` içinde repository üzerinden yazılır.
 */

const AUTHZ_TENANT_TABLES = [
  'project_roles',
  'project_role_actors',
  'permission_schemes',
  'permission_grants',
  'project_permission_schemes',
] as const;

const template = renderRlsTemplate('x');
const CANONICAL_USING = /^\s*USING\s+\((.+)\)\s*$/m.exec(template)?.[1];
const CANONICAL_CHECK = /^\s*WITH CHECK\s+\((.+)\);\s*$/m.exec(template)?.[1];

let h: Harness;

beforeAll(async () => {
  h = await createHarness();
});

afterAll(async () => {
  await h.close();
});

type Tx = Parameters<Parameters<Harness['db']['tenant']>[1]>[0];

interface Victim {
  tenantId: string;
  roleId: string;
  roleName: string;
  schemeId: string;
  grantId: string;
  projectId: string;
}

/** Kurban tenant B: rol + scheme + grant + rol aktörü + proje ataması (repository, orbit_app, db.tenant(B)). */
async function seedVictim(): Promise<Victim> {
  const tenantId = await h.createTenantRow();
  const now = h.clock.now();
  const repo = h.repo;
  const v: Victim = {
    tenantId,
    roleId: uuidv7(),
    roleName: `Secret-${uuidv7().slice(-6)}`,
    schemeId: uuidv7(),
    grantId: uuidv7(),
    projectId: uuidv7(),
  };
  await h.db.tenant(tenantId, async (tx) => {
    const ctx = { tx, tenantId };
    await repo.roles.insert(ctx, {
      id: v.roleId,
      name: v.roleName,
      description: null,
      builtinKey: null,
      createdAt: now,
      updatedAt: now,
    });
    await repo.schemes.insert(ctx, {
      id: v.schemeId,
      name: `Scheme-${v.schemeId.slice(-6)}`,
      description: null,
      isDefault: false,
      createdAt: now,
      updatedAt: now,
    });
    await repo.grants.insert(ctx, {
      id: v.grantId,
      schemeId: v.schemeId,
      permission: 'issue.edit',
      granteeType: 'project_role',
      granteeId: v.roleId,
      condition: [],
      createdBy: null,
    });
    await repo.roleActors.insertMany(
      ctx,
      v.projectId,
      v.roleId,
      [{ type: 'user', id: uuidv7() }],
      null,
    );
    await repo.assignments.upsert(ctx, {
      projectId: v.projectId,
      schemeId: v.schemeId,
      assignedBy: null,
      at: now,
    });
  });
  return v;
}

/** Saldırgan tenant A + kurban B; `asA` A'nın bağlamıyla (`{ tx, tenantId: A }`) repository çağırır. */
async function attackerAndVictim() {
  const a = await h.createTenantRow();
  const victim = await seedVictim();
  const repo = h.repo;
  const asA = <T>(fn: (ctx: { tx: Tx; tenantId: string }) => Promise<T>) =>
    h.db.tenant(a, (tx) => fn({ tx, tenantId: a }));
  return { victim, repo, asA };
}

const truthRow = async (victim: Victim) => {
  const [row] = await h.truth<{ role_name: string; grants: number; actors: number }[]>`
    SELECT (SELECT name FROM project_roles WHERE id = ${victim.roleId})                           AS role_name,
           (SELECT count(*)::int FROM permission_grants WHERE id = ${victim.grantId})              AS grants,
           (SELECT count(*)::int FROM project_role_actors WHERE project_id = ${victim.projectId}) AS actors`;
  return row;
};

/** Aynı senaryolar iki koşulda: RLS açık (bugün yeşil) ve RLS düşük (ikinci hat; bugün KIRMIZI). */
function crossTenantScenarios(): void {
  it("roles.findById with A's context and B's role id → null", async () => {
    // Arrange
    const { victim, repo, asA } = await attackerAndVictim();

    // Act
    const found = await asA((ctx) => repo.roles.findById(ctx, victim.roleId));

    // Assert
    expect(found).toBeNull();
  });

  it("schemes.findById with A's context and B's scheme id → null", async () => {
    // Arrange
    const { victim, repo, asA } = await attackerAndVictim();

    // Act
    const found = await asA((ctx) => repo.schemes.findById(ctx, victim.schemeId));

    // Assert
    expect(found).toBeNull();
  });

  it("grants.findById with A's context and B's scheme/grant ids → null", async () => {
    // Arrange
    const { victim, repo, asA } = await attackerAndVictim();

    // Act
    const found = await asA((ctx) => repo.grants.findById(ctx, victim.schemeId, victim.grantId));

    // Assert
    expect(found).toBeNull();
  });

  it("roleActors.listForProject with A's context and B's project id → []", async () => {
    // Arrange
    const { victim, repo, asA } = await attackerAndVictim();

    // Act
    const rows = await asA((ctx) => repo.roleActors.listForProject(ctx, victim.projectId));

    // Assert
    expect(rows).toEqual([]);
  });

  it("assignments.get with A's context and B's project id → null", async () => {
    // Arrange
    const { victim, repo, asA } = await attackerAndVictim();

    // Act
    const found = await asA((ctx) => repo.assignments.get(ctx, victim.projectId));

    // Assert
    expect(found).toBeNull();
  });

  it("roles.update with A's context on B's role → null and B's role name is unchanged (migrator truth)", async () => {
    // Arrange
    const { victim, repo, asA } = await attackerAndVictim();

    // Act
    const updated = await asA((ctx) =>
      repo.roles.update(ctx, victim.roleId, { name: 'hijacked', updatedAt: h.clock.now() }),
    );

    // Assert
    expect({ updated, roleName: (await truthRow(victim))?.role_name }).toEqual({
      updated: null,
      roleName: victim.roleName,
    });
  });

  it("grants.deleteMany with A's context and B's grant id → [] and B's grant still exists (migrator truth)", async () => {
    // Arrange
    const { victim, repo, asA } = await attackerAndVictim();

    // Act
    const deleted = await asA((ctx) => repo.grants.deleteMany(ctx, [victim.grantId]));

    // Assert — A7b: dönüş gerçekten silinen id'ler (eskiden sayı)
    expect({ deleted, grants: (await truthRow(victim))?.grants }).toEqual({
      deleted: [],
      grants: 1,
    });
  });

  it("grants.residueGranteeIds with A's context, B's scheme id and B's grantee bound → [] (A7b BL-200; hand-written SQL, forTenant line alone)", async () => {
    // Arrange — B'de bir user grant'i; sınır çok ileride (filtre olmasa kalıntı sayılırdı)
    const { victim, repo, asA } = await attackerAndVictim();
    const victimUser = uuidv7();
    await h.db.tenant(victim.tenantId, (tx) =>
      repo.grants.insert(
        { tx, tenantId: victim.tenantId },
        {
          id: uuidv7(),
          schemeId: victim.schemeId,
          permission: 'worklog.add',
          granteeType: 'user',
          granteeId: victimUser,
          condition: [],
          createdBy: null,
        },
      ),
    );
    const farFuture = asDbInstant('2200-01-01T00:00:00.000000Z');

    // Act
    const asVictim = await h.db.tenant(victim.tenantId, (tx) =>
      repo.grants.residueGranteeIds({ tx, tenantId: victim.tenantId }, victim.schemeId, [
        { userId: victimUser, before: farFuture },
      ]),
    );
    const asAttacker = await asA((ctx) =>
      repo.grants.residueGranteeIds(ctx, victim.schemeId, [
        { userId: victimUser, before: farFuture },
      ]),
    );

    // Assert — pozitif kontrol: B'nin kendi bağlamında görünür
    expect({ asVictim, asAttacker }).toEqual({ asVictim: [victimUser], asAttacker: [] });
  });

  it("roles.existingIds with A's context and B's role id → [] (A7b; forTenant line alone)", async () => {
    // Arrange
    const { victim, repo, asA } = await attackerAndVictim();
    const existingIds = (repo.roles as unknown as Record<string, unknown>).existingIds;

    // Act
    const seen = await asA((ctx) =>
      typeof existingIds === 'function'
        ? (existingIds as (...a: unknown[]) => Promise<string[]>).call(
            repo.roles,
            ctx,
            [victim.roleId],
            { lock: 'key_share' },
          )
        : Promise.reject(new TypeError('roles.existingIds is not implemented')),
    );

    // Assert
    expect(seen).toEqual([]);
  });

  it("roleActors.deleteByProject with A's context and B's project id → 0 and B's actors survive (migrator truth)", async () => {
    // Arrange
    const { victim, repo, asA } = await attackerAndVictim();

    // Act
    const deleted = await asA((ctx) => repo.roleActors.deleteByProject(ctx, victim.projectId));

    // Assert
    expect({ deleted, actors: (await truthRow(victim))?.actors }).toEqual({
      deleted: 0,
      actors: 1,
    });
  });
}

describe('authz repository cross-tenant access — control: RLS line intact (first line alone)', () => {
  crossTenantScenarios();
});

describe('authz repository cross-tenant access — RLS line dropped: the repository tenant filter alone must isolate (BL-94)', () => {
  beforeAll(async () => {
    expect([CANONICAL_USING, CANONICAL_CHECK]).toEqual([expect.any(String), expect.any(String)]);
    for (const table of AUTHZ_TENANT_TABLES) {
      await h.truth.unsafe(
        `ALTER POLICY tenant_isolation ON ${table} USING (true) WITH CHECK (true)`,
      );
    }
  });

  afterAll(async () => {
    for (const table of AUTHZ_TENANT_TABLES) {
      await h.truth.unsafe(
        `ALTER POLICY tenant_isolation ON ${table} USING (${CANONICAL_USING}) WITH CHECK (${CANONICAL_CHECK})`,
      );
    }
    // Geri yükleme doğrulaması: sonraki dosyalar kanonik policy ile koşmalı
    const restored = await h.truth<{ tablename: string; qual: string; with_check: string }[]>`
      SELECT tablename, qual, with_check FROM pg_policies
      WHERE policyname = 'tenant_isolation' AND tablename IN ${h.truth(AUTHZ_TENANT_TABLES)}`;
    expect(restored.filter((p) => !/app\.tenant_id/.test(p.qual + p.with_check))).toEqual([]);
  });

  crossTenantScenarios();
});
