import { ConflictError, uuidv7 } from '@orbit/core';
import type { TenantTx } from '@orbit/db';
import {
  describePostgresOnly,
  runRepositoryContract,
  type ContractRunner,
} from '@orbit/db/testing/contract';
import { afterAll, beforeAll, describe, expect } from 'vitest';

import { authzCtx, type AuthzCtx } from '../../src/application/context.js';
import { createDrizzleAuthzRepository } from '../../src/infrastructure/drizzle-authz-repository.js';
import {
  ACTOR,
  T1,
  authzRepositoryContract,
  makeGrant,
  makeRole,
  makeScheme,
  type AuthzContractEnv,
} from '../contract/authz-repository.contract.js';
import { createHarness, type Harness } from './harness.js';

/**
 * Sözleşme × Drizzle (gerçek Postgres, orbit_app + RLS) + yalnızca Postgres'in verdiği garantiler (CASCADE, FOR UPDATE
 * yarışı, RLS çapraz tenant yazımı) — BL-115. Senaryo başına yeni tenant satırı (harness, migrator) ve teardown'da
 * `deleteTenant`. Tenant verisi yalnızca repo üzerinden `db.tenant()` ile yazılır; migrator yalnızca tenants satırı,
 * doğrulama (truth) ve temizlik için.
 */

const repo = createDrizzleAuthzRepository();
let h: Harness;

beforeAll(async () => {
  h = await createHarness();
});

afterAll(async () => {
  await h.close();
});

const runner: ContractRunner<AuthzContractEnv> = {
  impl: 'postgres',
  async setup() {
    const tenantId = await h.createTenantRow();
    return {
      impl: 'postgres',
      repo,
      tenantId,
      ctx: (tx: TenantTx) => authzCtx(tx),
      inTenant<T>(fn: (tx: TenantTx) => Promise<T>, forTenant: string = tenantId): Promise<T> {
        return h.db.tenant(forTenant, fn);
      },
    };
  },
  async teardown(env) {
    await h.deleteTenant(env.tenantId);
  },
};

runRepositoryContract(authzRepositoryContract, runner);

describePostgresOnly('authz repository', runner, (itEnv) => {
  function as<T>(tenantId: string, fn: (ctx: AuthzCtx) => Promise<T>): Promise<T> {
    return h.db.tenant(tenantId, (tx) => fn(authzCtx(tx)));
  }

  itEnv(
    '5 concurrent setDefault calls towards two schemes: exactly one default remains, every call targeting the loser gets ConflictError',
    async (env) => {
      // Arrange
      const t = env.tenantId;
      const current = makeScheme({ name: 'Default', isDefault: true });
      const s1 = makeScheme({ name: 'S1' });
      const s2 = makeScheme({ name: 'S2' });
      await as(t, async (ctx) => {
        for (const s of [current, s1, s2]) await repo.schemes.insert(ctx, s);
      });
      const targets = [s1.id, s2.id, s1.id, s2.id, s1.id];

      // Act — ayrı db.tenant tx'leri; hepsi aynı "mevcut varsayılan"ı (uygulamanın findDefault'u) görür
      const results = await Promise.allSettled(
        targets.map((toId) =>
          as(t, (ctx) => repo.schemes.setDefault(ctx, { fromId: current.id, toId, at: T1 })),
        ),
      );

      // Assert
      const defaults = await h.truth<{ id: string }[]>`
      SELECT id FROM permission_schemes WHERE tenant_id = ${t} AND is_default`;
      expect(defaults).toHaveLength(1);
      const winner = defaults[0]?.id;
      expect([s1.id, s2.id]).toContain(winner);
      const outcome = results.map((r) =>
        r.status === 'fulfilled' ? 'ok' : r.reason instanceof ConflictError ? 'conflict' : r.reason,
      );
      // "son yazan kazanır" olsaydı son çağrının hedefi kazanır ve hiçbir çağrı reddedilmezdi
      expect(outcome).toEqual(targets.map((toId) => (toId === winner ? 'ok' : 'conflict')));
    },
    10_000,
  );

  itEnv(
    "roles.delete cascades to the role's project_role_actors rows and leaves other roles' actors",
    async (env) => {
      // Arrange
      const t = env.tenantId;
      const role = makeRole({ name: 'Doomed' });
      const kept = makeRole({ name: 'Kept' });
      const [p1, p2] = [uuidv7(), uuidv7()];
      await as(t, async (ctx) => {
        await repo.roles.insert(ctx, role);
        await repo.roles.insert(ctx, kept);
        await repo.roleActors.insertMany(
          ctx,
          p1,
          role.id,
          [
            { type: 'user', id: ACTOR.U1 },
            { type: 'group', id: ACTOR.G1 },
          ],
          null,
        );
        await repo.roleActors.insertMany(ctx, p2, role.id, [{ type: 'user', id: ACTOR.U1 }], null);
        await repo.roleActors.insertMany(ctx, p1, kept.id, [{ type: 'user', id: ACTOR.U2 }], null);
      });

      // Act
      const deleted = await as(t, (ctx) => repo.roles.delete(ctx, role.id));

      // Assert (migrator truth: RLS'siz gerçek satır sayısı)
      const [counts] = await h.truth<{ doomed: number; kept: number }[]>`
      SELECT (SELECT count(*)::int FROM project_role_actors WHERE tenant_id = ${t} AND role_id = ${role.id}) AS doomed,
             (SELECT count(*)::int FROM project_role_actors WHERE tenant_id = ${t} AND role_id = ${kept.id}) AS kept`;
      expect({ deleted, counts }).toEqual({ deleted: true, counts: { doomed: 0, kept: 1 } });
    },
  );

  describe('cross-tenant writes (RLS): tenant B handle, tenant A ids', () => {
    async function victim(env: AuthzContractEnv, another: () => Promise<AuthzContractEnv>) {
      const a = env.tenantId;
      const b = (await another()).tenantId;
      const role = makeRole({ name: 'Secret' });
      const scheme = makeScheme({ name: 'Private' });
      const grant = makeGrant(scheme.id);
      await as(a, async (ctx) => {
        await repo.roles.insert(ctx, role);
        await repo.schemes.insert(ctx, scheme);
        await repo.grants.insert(ctx, grant);
      });
      const truth = async () => {
        const [row] = await h.truth<{ role_name: string; schemes: number; grants: number }[]>`
          SELECT (SELECT name FROM project_roles WHERE id = ${role.id})                    AS role_name,
                 (SELECT count(*)::int FROM permission_schemes WHERE id = ${scheme.id})    AS schemes,
                 (SELECT count(*)::int FROM permission_grants WHERE id = ${grant.id})      AS grants`;
        return row;
      };
      return { a, b, role, scheme, grant, truth };
    }

    itEnv(
      "roles.update of A's role through B's handle → null; A's role name unchanged",
      async (env, another) => {
        // Arrange
        const v = await victim(env, another);

        // Act
        const updated = await as(v.b, (ctx) =>
          repo.roles.update(ctx, v.role.id, { name: 'hijacked', updatedAt: T1 }),
        );

        // Assert
        expect({ updated, truth: await v.truth() }).toEqual({
          updated: null,
          truth: { role_name: 'Secret', schemes: 1, grants: 1 },
        });
      },
    );

    itEnv(
      "grants.deleteMany of A's grant ids through B's handle → [] (nothing deleted); A's grant still exists",
      async (env, another) => {
        // Arrange
        const v = await victim(env, another);

        // Act
        const deleted = await as(v.b, (ctx) => repo.grants.deleteMany(ctx, [v.grant.id]));

        // Assert
        // A7b: deleteMany gerçekten silinen id'leri döner (eskiden sayı)
        expect({ deleted, truth: await v.truth() }).toEqual({
          deleted: [],
          truth: { role_name: 'Secret', schemes: 1, grants: 1 },
        });
      },
    );

    itEnv(
      "schemes.delete of A's scheme through B's handle → false; A's scheme and its grants survive",
      async (env, another) => {
        // Arrange
        const v = await victim(env, another);

        // Act
        const deleted = await as(v.b, (ctx) => repo.schemes.delete(ctx, v.scheme.id));

        // Assert
        expect({ deleted, truth: await v.truth() }).toEqual({
          deleted: false,
          truth: { role_name: 'Secret', schemes: 1, grants: 1 },
        });
      },
    );
  });
});
