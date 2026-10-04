import { ConflictError, NotFoundError, ValidationError, asDbInstant, uuidv7 } from '@orbit/core';
import type { RoleActor } from '@orbit/contracts';
import type { TenantTx } from '@orbit/db';
import { defineRepositoryContract, type ContractEnvBase } from '@orbit/db/testing/contract';
import { expect } from 'vitest';

import type { AuthzCtx } from '../../src/application/context.js';
import type { AuthzRepository, RoleActorRow } from '../../src/application/ports.js';
import type { ProjectRole } from '../../src/domain/role.js';
import type { Grant, PermissionScheme } from '../../src/domain/scheme.js';

/**
 * AuthzRepository sözleşmesi (BL-47 kalıbı; BL-115 + BL-118) — fake (`src/testing/in-memory.ts`) ve Drizzle
 * (`src/infrastructure/drizzle-authz-repository.ts`) AYNI senaryolardan geçer. Referans davranış Drizzle'ınkidir:
 * bir senaryo fake'te kırmızıysa fake hizalanır, senaryo değil.
 *
 * Tohumlama yalnızca repo'nun kendi yazma metotlarıyla (implementasyona özgü seed yok). Her senaryo taze tenant'ta.
 * Başarısız yazım kendi `inTenant`'ında: Postgres'te hata tx'i düşürür (25P02), doğrulama ayrı tx'te.
 * Postgres'in tek başına verdiği garantiler (CASCADE, FOR UPDATE yarışı, RLS) burada DEĞİL:
 * `test/integration/authz-repository.contract.test.ts` → `describePostgresOnly`.
 */

export interface AuthzContractEnv extends ContractEnvBase<AuthzRepository> {
  /** Tutamaktan repo bağlamı (`authzCtx`). */
  ctx(tx: TenantTx): AuthzCtx;
}

export const T0 = new Date('2026-09-15T10:00:00.000Z');
export const T1 = new Date('2026-09-15T11:00:00.000Z');

/**
 * Aktör id'leri sabit ve sıralı (U1 < U2 < U3; G1 < G2): `project_role_actors` PK'si tenant_id içerir, sabit id
 * senaryolar arası çakışmaz. Rol/scheme/grant id'leri global PK → uuidv7.
 */
export const ACTOR = {
  U1: '0199a000-0000-7000-8000-000000000001',
  U2: '0199a000-0000-7000-8000-000000000002',
  U3: '0199a000-0000-7000-8000-000000000003',
  G1: '0199a000-0000-7000-8000-00000000000a',
  G2: '0199a000-0000-7000-8000-00000000000b',
} as const;

export function makeRole(overrides: Partial<ProjectRole> = {}): ProjectRole {
  return {
    id: uuidv7(),
    name: 'QA',
    description: null,
    builtinKey: null,
    createdAt: T0,
    updatedAt: T0,
    ...overrides,
  };
}

export function makeScheme(overrides: Partial<PermissionScheme> = {}): PermissionScheme {
  return {
    id: uuidv7(),
    name: 'Scheme',
    description: null,
    isDefault: false,
    createdAt: T0,
    updatedAt: T0,
    ...overrides,
  };
}

export function makeGrant(schemeId: string, overrides: Partial<Grant> = {}): Grant {
  return {
    id: uuidv7(),
    schemeId,
    permission: 'issue.edit',
    granteeType: 'anyone_logged_in',
    granteeId: null,
    condition: [],
    createdAt: T0,
    createdBy: null,
    ...overrides,
  };
}

/** İki rol, id'leri artan sırada (`[low, high]`) — sıra senaryoları için. */
function twoRolesAscending(): [ProjectRole, ProjectRole] {
  const [a, b] = [uuidv7(), uuidv7()].sort();
  return [makeRole({ id: a, name: 'Alpha' }), makeRole({ id: b, name: 'Beta' })];
}

const user = (id: string): RoleActor => ({ type: 'user', id });
const group = (id: string): RoleActor => ({ type: 'group', id });

/** Sırası sözleşme dışı olan listeler için kanonik sıra (Drizzle ORDER BY'sız dönen metotlar). */
const byKey =
  <T>(key: (row: T) => string) =>
  (a: T, b: T) =>
    key(a) < key(b) ? -1 : 1;
const sortRows = (rows: RoleActorRow[]) =>
  [...rows].sort(byKey((r) => `${r.roleId}|${r.type}|${r.id}`));
const sortById = <T extends { id: string }>(rows: T[]) => [...rows].sort(byKey((r) => r.id));

/**
 * A7b (S2 ek şartı): `permission_grants.created_at` repository'nin (Drizzle: DB `clock_timestamp()`; fake: kendi saati)
 * değeridir, domain nesnesindeki `createdAt` yok sayılır → grant karşılaştırmalarında createdAt "bir Date".
 * Gerçek kaynak (DB saati) Postgres-only testte: `test/integration/created-at.test.ts`.
 */
const persisted = (grant: Grant) => ({ ...grant, createdAt: expect.any(Date) as unknown as Date });

/** A7b: `createdBefore` sınırı her iki uygulamanın saat kaynağından bağımsız olsun diye çok uzak uçlar. */
const FAR_PAST = '2000-01-01 00:00:00+00'; // µs DB metni biçimi (S2 (a): sınır SQL'de)
const FAR_FUTURE = '2200-01-01 00:00:00+00';

/** Bugün olmayan A7b metotları/seçenekleri için gevşek çağrı (yoksa açık TypeError → kırmızı). */
function callRepo<T>(target: object, name: string, ...args: unknown[]): Promise<T> {
  const fn = (target as Record<string, unknown>)[name];
  if (typeof fn !== 'function') throw new TypeError(`${name} is not implemented`);
  return (fn as (...a: unknown[]) => Promise<T>).apply(target, args);
}

async function seed(
  env: AuthzContractEnv,
  data: {
    roles?: ProjectRole[];
    schemes?: PermissionScheme[];
    grants?: Grant[];
    actors?: Array<{ projectId: string; roleId: string; actors: RoleActor[] }>;
  },
): Promise<void> {
  await env.inTenant(async (tx) => {
    const ctx = env.ctx(tx);
    for (const role of data.roles ?? []) await env.repo.roles.insert(ctx, role);
    for (const scheme of data.schemes ?? []) await env.repo.schemes.insert(ctx, scheme);
    for (const grant of data.grants ?? []) await env.repo.grants.insert(ctx, grant);
    for (const batch of data.actors ?? [])
      await env.repo.roleActors.insertMany(ctx, batch.projectId, batch.roleId, batch.actors, null);
  });
}

/** Proje → scheme atamaları (`assignments.upsert`; `assignedBy` null, `at` = T0) tek tenant tx'inde. */
async function assign(
  env: AuthzContractEnv,
  rows: ReadonlyArray<{ projectId: string; schemeId: string }>,
): Promise<void> {
  await env.inTenant(async (tx) => {
    const ctx = env.ctx(tx);
    for (const row of rows)
      await env.repo.assignments.upsert(ctx, { ...row, assignedBy: null, at: T0 });
  });
}

/** Tek repo çağrısı kendi tenant tx'inde. */
function run<T>(env: AuthzContractEnv, fn: (ctx: AuthzCtx) => Promise<T>): Promise<T> {
  return env.inTenant((tx) => fn(env.ctx(tx)));
}

export const authzRepositoryContract = defineRepositoryContract<AuthzContractEnv>(
  'authz repository',
  {
    // ---------- roles ----------

    'roles.insert persists the role and findById returns it unchanged': async (env) => {
      // Arrange
      const role = makeRole({ name: 'QA', description: 'Quality' });

      // Act
      await seed(env, { roles: [role] });

      // Assert
      expect(await run(env, (ctx) => env.repo.roles.findById(ctx, role.id))).toEqual(role);
    },

    'roles.insert with a name differing only in case → ConflictError and a single role remains':
      async (env) => {
        // Arrange
        await seed(env, { roles: [makeRole({ name: 'QA' })] });

        // Act
        const attempt = run(env, (ctx) => env.repo.roles.insert(ctx, makeRole({ name: 'qa' })));

        // Assert
        await expect(attempt).rejects.toBeInstanceOf(ConflictError);
        expect(await run(env, (ctx) => env.repo.roles.count(ctx))).toBe(1);
      },

    'roles.insert of a second role with the same builtinKey → ConflictError': async (env) => {
      // Arrange
      await seed(env, { roles: [makeRole({ name: 'Administrators', builtinKey: 'admin' })] });

      // Act
      const attempt = run(env, (ctx) =>
        env.repo.roles.insert(ctx, makeRole({ name: 'Admins 2', builtinKey: 'admin' })),
      );

      // Assert
      await expect(attempt).rejects.toBeInstanceOf(ConflictError);
    },

    'roles.update renames and redescribes the role, returning the persisted row': async (env) => {
      // Arrange
      const role = makeRole({ name: 'QA' });
      await seed(env, { roles: [role] });
      const expected: ProjectRole = { ...role, name: 'Testers', description: 'd', updatedAt: T1 };

      // Act
      const updated = await run(env, (ctx) =>
        env.repo.roles.update(ctx, role.id, { name: 'Testers', description: 'd', updatedAt: T1 }),
      );

      // Assert
      expect(updated).toEqual(expected);
      expect(await run(env, (ctx) => env.repo.roles.findById(ctx, role.id))).toEqual(expected);
    },

    'roles.update may change only the letter case of its own name': async (env) => {
      // Arrange
      const role = makeRole({ name: 'QA' });
      await seed(env, { roles: [role] });

      // Act
      const updated = await run(env, (ctx) =>
        env.repo.roles.update(ctx, role.id, { name: 'qa', updatedAt: T1 }),
      );

      // Assert
      expect(updated).toEqual({ ...role, name: 'qa', updatedAt: T1 });
    },

    'roles.update to another role name (case-insensitive) → ConflictError and the row is unchanged':
      async (env) => {
        // Arrange
        const qa = makeRole({ name: 'QA' });
        const ops = makeRole({ name: 'Ops' });
        await seed(env, { roles: [qa, ops] });

        // Act
        const attempt = run(env, (ctx) =>
          env.repo.roles.update(ctx, ops.id, { name: 'qa', updatedAt: T1 }),
        );

        // Assert
        await expect(attempt).rejects.toBeInstanceOf(ConflictError);
        expect(await run(env, (ctx) => env.repo.roles.findById(ctx, ops.id))).toEqual(ops);
      },

    'roles.update of an unknown role id → null': async (env) => {
      // Act
      const updated = await run(env, (ctx) =>
        env.repo.roles.update(ctx, uuidv7(), { name: 'X', updatedAt: T1 }),
      );

      // Assert
      expect(updated).toBeNull();
    },

    'roles.delete returns true once, then false; the role is gone': async (env) => {
      // Arrange
      const role = makeRole();
      await seed(env, { roles: [role] });

      // Act
      const first = await run(env, (ctx) => env.repo.roles.delete(ctx, role.id));
      const second = await run(env, (ctx) => env.repo.roles.delete(ctx, role.id));

      // Assert
      expect({
        first,
        second,
        found: await run(env, (ctx) => env.repo.roles.findById(ctx, role.id)),
      }).toEqual({ first: true, second: false, found: null });
    },

    // ---------- roleActors ----------

    'roleActors.listForProject orders rows by (roleId, actor type, actor id) — not insertion order (BL-118)':
      async (env) => {
        // Arrange
        const [low, high] = twoRolesAscending();
        const project = uuidv7();
        await seed(env, {
          roles: [low, high],
          actors: [
            { projectId: project, roleId: high.id, actors: [user(ACTOR.U2), group(ACTOR.G1)] },
            {
              projectId: project,
              roleId: low.id,
              actors: [user(ACTOR.U2), user(ACTOR.U1), group(ACTOR.G2)],
            },
            { projectId: uuidv7(), roleId: low.id, actors: [user(ACTOR.U3)] },
          ],
        });

        // Act
        const rows = await run(env, (ctx) => env.repo.roleActors.listForProject(ctx, project));

        // Assert
        expect(rows).toEqual([
          { roleId: low.id, type: 'group', id: ACTOR.G2 },
          { roleId: low.id, type: 'user', id: ACTOR.U1 },
          { roleId: low.id, type: 'user', id: ACTOR.U2 },
          { roleId: high.id, type: 'group', id: ACTOR.G1 },
          { roleId: high.id, type: 'user', id: ACTOR.U2 },
        ]);
      },

    'roleActors.listForProjectRole orders actors by (type, id) — not insertion order (BL-118)':
      async (env) => {
        // Arrange
        const role = makeRole();
        const project = uuidv7();
        await seed(env, {
          roles: [role],
          actors: [
            {
              projectId: project,
              roleId: role.id,
              actors: [user(ACTOR.U2), user(ACTOR.U1), group(ACTOR.G2), group(ACTOR.G1)],
            },
          ],
        });

        // Act
        const actors = await run(env, (ctx) =>
          env.repo.roleActors.listForProjectRole(ctx, project, role.id),
        );

        // Assert
        expect(actors).toEqual([group(ACTOR.G1), group(ACTOR.G2), user(ACTOR.U1), user(ACTOR.U2)]);
      },

    'roleActors.listForRole returns the role’s (project, actor) rows across projects and nothing else':
      async (env) => {
        // Arrange
        const [role, other] = twoRolesAscending();
        const [p1, p2] = [uuidv7(), uuidv7()];
        await seed(env, {
          roles: [role, other],
          actors: [
            { projectId: p1, roleId: role.id, actors: [user(ACTOR.U1), group(ACTOR.G1)] },
            { projectId: p2, roleId: role.id, actors: [user(ACTOR.U1)] },
            { projectId: p1, roleId: other.id, actors: [user(ACTOR.U2)] },
          ],
        });

        // Act
        const rows = await run(env, (ctx) => env.repo.roleActors.listForRole(ctx, role.id));

        // Assert — sıra sözleşme dışı (Drizzle ORDER BY'sız)
        const key = (r: { projectId: string; type: string; id: string }) =>
          `${r.projectId}|${r.type}|${r.id}`;
        expect([...rows].sort(byKey(key))).toEqual(
          [
            { projectId: p1, type: 'user', id: ACTOR.U1 },
            { projectId: p1, type: 'group', id: ACTOR.G1 },
            { projectId: p2, type: 'user', id: ACTOR.U1 },
          ].sort(byKey(key)),
        );
      },

    'roleActors.insertMany ignores an already-present actor (no duplicate row, no error)': async (
      env,
    ) => {
      // Arrange
      const role = makeRole();
      const project = uuidv7();
      await seed(env, {
        roles: [role],
        actors: [{ projectId: project, roleId: role.id, actors: [user(ACTOR.U1)] }],
      });

      // Act
      await run(env, (ctx) =>
        env.repo.roleActors.insertMany(ctx, project, role.id, [user(ACTOR.U1)], null),
      );

      // Assert
      expect(
        await run(env, (ctx) => env.repo.roleActors.listForProjectRole(ctx, project, role.id)),
      ).toEqual([user(ACTOR.U1)]);
    },

    'roleActors.insertMany for an unknown role → ValidationError (FK) and nothing is written':
      async (env) => {
        // Arrange
        const project = uuidv7();

        // Act
        const attempt = run(env, (ctx) =>
          env.repo.roleActors.insertMany(ctx, project, uuidv7(), [user(ACTOR.U1)], null),
        );

        // Assert
        await expect(attempt).rejects.toBeInstanceOf(ValidationError);
        expect(await run(env, (ctx) => env.repo.roleActors.listForProject(ctx, project))).toEqual(
          [],
        );
      },

    'roleActors.deleteByActor(user) removes that user’s rows in every project/role, keeps a group with the same id':
      async (env) => {
        // Arrange
        const [role, other] = twoRolesAscending();
        const [p1, p2] = [uuidv7(), uuidv7()];
        await seed(env, {
          roles: [role, other],
          actors: [
            {
              projectId: p1,
              roleId: role.id,
              actors: [user(ACTOR.U1), group(ACTOR.U1), user(ACTOR.U2)],
            },
            { projectId: p1, roleId: other.id, actors: [user(ACTOR.U1)] },
            { projectId: p2, roleId: role.id, actors: [user(ACTOR.U1)] },
          ],
        });

        // Act
        const removed = await run(env, (ctx) =>
          env.repo.roleActors.deleteByActor(ctx, user(ACTOR.U1)),
        );

        // Assert
        const left = await run(env, async (ctx) => [
          ...(await env.repo.roleActors.listForProject(ctx, p1)),
          ...(await env.repo.roleActors.listForProject(ctx, p2)),
        ]);
        expect({ removed, left: sortRows(left) }).toEqual({
          removed: 3,
          left: sortRows([
            { roleId: role.id, type: 'group', id: ACTOR.U1 },
            { roleId: role.id, type: 'user', id: ACTOR.U2 },
          ]),
        });
      },

    'roleActors.deleteByProject removes every role’s actors of that project only and returns the count':
      async (env) => {
        // Arrange
        const [role, other] = twoRolesAscending();
        const [target, kept] = [uuidv7(), uuidv7()];
        await seed(env, {
          roles: [role, other],
          actors: [
            { projectId: target, roleId: role.id, actors: [user(ACTOR.U1), group(ACTOR.G1)] },
            { projectId: target, roleId: other.id, actors: [user(ACTOR.U2)] },
            { projectId: kept, roleId: role.id, actors: [user(ACTOR.U1)] },
          ],
        });

        // Act
        const removed = await run(env, (ctx) => env.repo.roleActors.deleteByProject(ctx, target));

        // Assert
        expect({
          removed,
          target: await run(env, (ctx) => env.repo.roleActors.listForProject(ctx, target)),
          kept: await run(env, (ctx) => env.repo.roleActors.listForProject(ctx, kept)),
        }).toEqual({
          removed: 3,
          target: [],
          kept: [{ roleId: role.id, type: 'user', id: ACTOR.U1 }],
        });
      },

    // ---------- schemes ----------

    'schemes.update renames and redescribes the scheme, returning the persisted row': async (
      env,
    ) => {
      // Arrange
      const scheme = makeScheme({ name: 'Locked' });
      await seed(env, { schemes: [scheme] });
      const expected: PermissionScheme = {
        ...scheme,
        name: 'Open',
        description: 'd',
        updatedAt: T1,
      };

      // Act
      const updated = await run(env, (ctx) =>
        env.repo.schemes.update(ctx, scheme.id, { name: 'Open', description: 'd', updatedAt: T1 }),
      );

      // Assert
      expect(updated).toEqual(expected);
      expect(await run(env, (ctx) => env.repo.schemes.findById(ctx, scheme.id))).toEqual(expected);
    },

    'schemes.update to another scheme name (case-insensitive) → ConflictError and the row is unchanged':
      async (env) => {
        // Arrange
        const locked = makeScheme({ name: 'Locked' });
        const open = makeScheme({ name: 'Open' });
        await seed(env, { schemes: [locked, open] });

        // Act
        const attempt = run(env, (ctx) =>
          env.repo.schemes.update(ctx, open.id, { name: 'LOCKED', updatedAt: T1 }),
        );

        // Assert
        await expect(attempt).rejects.toBeInstanceOf(ConflictError);
        expect(await run(env, (ctx) => env.repo.schemes.findById(ctx, open.id))).toEqual(open);
      },

    // BL-189: grants.add/replace scheme'i kilitli okur (Drizzle FOR NO KEY UPDATE); görünür sonuç findById ile aynı
    'schemes.findByIdForUpdate returns the own tenant’s scheme unchanged': async (env) => {
      // Arrange
      const scheme = makeScheme({ name: 'Locked', description: 'd' });
      await seed(env, { schemes: [scheme] });

      // Act
      const found = await run(env, (ctx) => env.repo.schemes.findByIdForUpdate(ctx, scheme.id));

      // Assert
      expect(found).toEqual(scheme);
    },

    'schemes.findByIdForUpdate of another tenant’s scheme or an unknown id → null': async (env) => {
      // Arrange
      const scheme = makeScheme({ name: 'Private' });
      await seed(env, { schemes: [scheme] });
      const otherTenant = uuidv7();

      // Act
      const seen = await env.inTenant(
        (tx) => env.repo.schemes.findByIdForUpdate(env.ctx(tx), scheme.id),
        otherTenant,
      );
      const unknown = await run(env, (ctx) => env.repo.schemes.findByIdForUpdate(ctx, uuidv7()));

      // Assert
      expect({ seen, unknown }).toEqual({ seen: null, unknown: null });
    },

    'schemes.update of an unknown scheme id → null': async (env) => {
      // Act
      const updated = await run(env, (ctx) =>
        env.repo.schemes.update(ctx, uuidv7(), { name: 'X', updatedAt: T1 }),
      );

      // Assert
      expect(updated).toBeNull();
    },

    'schemes.setDefault flips the old default to false and the new one to true, both stamped with `at`':
      async (env) => {
        // Arrange
        const current = makeScheme({ name: 'Default', isDefault: true });
        const next = makeScheme({ name: 'Next' });
        await seed(env, { schemes: [current, next] });

        // Act
        await run(env, (ctx) =>
          env.repo.schemes.setDefault(ctx, { fromId: current.id, toId: next.id, at: T1 }),
        );

        // Assert
        const after = await run(env, async (ctx) => ({
          current: await env.repo.schemes.findById(ctx, current.id),
          next: await env.repo.schemes.findById(ctx, next.id),
          default: await env.repo.schemes.findDefault(ctx),
        }));
        expect(after).toEqual({
          current: { ...current, isDefault: false, updatedAt: T1 },
          next: { ...next, isDefault: true, updatedAt: T1 },
          default: { ...next, isDefault: true, updatedAt: T1 },
        });
      },

    'schemes.setDefault to an unknown scheme → NotFoundError and the current default is untouched':
      async (env) => {
        // Arrange
        const current = makeScheme({ name: 'Default', isDefault: true });
        await seed(env, { schemes: [current] });

        // Act
        const attempt = run(env, (ctx) =>
          env.repo.schemes.setDefault(ctx, { fromId: current.id, toId: uuidv7(), at: T1 }),
        );

        // Assert
        await expect(attempt).rejects.toBeInstanceOf(NotFoundError);
        expect(await run(env, (ctx) => env.repo.schemes.findDefault(ctx))).toEqual(current);
      },

    // ---------- grants ----------

    'grants.count counts only the given scheme’s grants': async (env) => {
      // Arrange
      const [s1, s2] = [makeScheme({ name: 'S1' }), makeScheme({ name: 'S2' })];
      await seed(env, {
        schemes: [s1, s2],
        grants: [
          makeGrant(s1.id, { permission: 'issue.edit' }),
          makeGrant(s1.id, { permission: 'project.browse' }),
          makeGrant(s2.id, { permission: 'issue.edit' }),
        ],
      });

      // Act
      const counts = await run(env, async (ctx) => [
        await env.repo.grants.count(ctx, s1.id),
        await env.repo.grants.count(ctx, s2.id),
        await env.repo.grants.count(ctx, uuidv7()),
      ]);

      // Assert
      expect(counts).toEqual([2, 1, 0]);
    },

    'grants.deleteByGrantee(user) returns the removed grants and keeps a group grant with the same id':
      async (env) => {
        // Arrange
        const scheme = makeScheme();
        const g1 = makeGrant(scheme.id, {
          permission: 'issue.edit',
          granteeType: 'user',
          granteeId: ACTOR.U1,
          condition: [{ field: 'priority', in: ['high', 'low'] }],
        });
        const g2 = makeGrant(scheme.id, {
          permission: 'project.browse',
          granteeType: 'user',
          granteeId: ACTOR.U1,
          createdBy: ACTOR.U3,
        });
        const sameIdGroup = makeGrant(scheme.id, { granteeType: 'group', granteeId: ACTOR.U1 });
        const otherUser = makeGrant(scheme.id, { granteeType: 'user', granteeId: ACTOR.U2 });
        await seed(env, { schemes: [scheme], grants: [g1, g2, sameIdGroup, otherUser] });

        // Act
        const removed = await run(env, (ctx) =>
          env.repo.grants.deleteByGrantee(ctx, 'user', ACTOR.U1),
        );

        // Assert — dönen listenin sırası sözleşme dışı (DELETE … RETURNING)
        expect({
          removed: sortById(removed),
          left: await run(env, (ctx) => env.repo.grants.listForScheme(ctx, scheme.id)),
        }).toEqual({
          removed: sortById([g1, g2]).map(persisted),
          left: [sameIdGroup, otherUser].map(persisted),
        });
      },

    // ---------- A7b: kilitli okumalar, gerçek silinenler, createdBefore, DB saati ----------

    // çapraz tenant (RLS + forTenant): integration `two-line-isolation.test.ts`
    'roles.existingIds returns only the ids that exist, ordered by id, lower case even for UPPER-case input':
      async (env) => {
        // Arrange
        const [low, high] = twoRolesAscending();
        await seed(env, { roles: [low, high] });

        // Act
        const ids = await run(env, (ctx) =>
          callRepo<string[]>(
            env.repo.roles,
            'existingIds',
            ctx,
            [high.id.toUpperCase(), uuidv7(), low.id],
            { lock: 'key_share' },
          ),
        );

        // Assert
        expect(ids).toEqual([low.id, high.id]);
      },

    'roles.existingIds of an empty list → []': async (env) => {
      // Act
      const ids = await run(env, (ctx) =>
        callRepo<string[]>(env.repo.roles, 'existingIds', ctx, [], { lock: 'key_share' }),
      );

      // Assert
      expect(ids).toEqual([]);
    },

    'roles.findById with a lock option (key_share / update) returns the same role as the plain read':
      async (env) => {
        // Arrange
        const role = makeRole({ name: 'Locked read' });
        await seed(env, { roles: [role] });

        // Act
        const found = await run(env, async (ctx) => ({
          keyShare: await callRepo(env.repo.roles, 'findById', ctx, role.id, { lock: 'key_share' }),
          update: await callRepo(env.repo.roles, 'findById', ctx, role.id, { lock: 'update' }),
        }));

        // Assert
        expect(found).toEqual({ keyShare: role, update: role });
      },

    'grants.insert returns the persisted grant (createdAt set by the repository) and findById reads it back identically':
      async (env) => {
        // Arrange
        const scheme = makeScheme();
        await seed(env, { schemes: [scheme] });
        const grant = makeGrant(scheme.id, { granteeType: 'user', granteeId: ACTOR.U1 });

        // Act
        const returned = await run(env, (ctx) => env.repo.grants.insert(ctx, grant));

        // Assert
        expect(returned).toEqual(persisted(grant));
        expect(await run(env, (ctx) => env.repo.grants.findById(ctx, scheme.id, grant.id))).toEqual(
          returned,
        );
      },

    'grants.insertMany returns the persisted grants in input order': async (env) => {
      // Arrange
      const scheme = makeScheme();
      await seed(env, { schemes: [scheme] });
      const grants = [
        makeGrant(scheme.id, { permission: 'issue.edit' }),
        makeGrant(scheme.id, { permission: 'project.browse' }),
      ];

      // Act
      const returned = await run(env, (ctx) => env.repo.grants.insertMany(ctx, grants));

      // Assert
      expect(returned).toEqual(grants.map(persisted));
    },

    'grants.deleteMany returns exactly the ids it deleted; unknown and already-deleted ids are not listed':
      async (env) => {
        // Arrange
        const scheme = makeScheme();
        const [g1, g2] = [
          makeGrant(scheme.id, { permission: 'issue.edit' }),
          makeGrant(scheme.id, { permission: 'project.browse' }),
        ];
        await seed(env, { schemes: [scheme], grants: [g1, g2] });

        // Act
        const first = await run(env, (ctx) =>
          env.repo.grants.deleteMany(ctx, [g2.id, uuidv7(), g1.id]),
        );
        const second = await run(env, (ctx) => env.repo.grants.deleteMany(ctx, [g1.id]));

        // Assert — sıra sözleşme dışı (RETURNING)
        expect({
          first: Array.isArray(first) ? [...first].sort() : first,
          second,
        }).toEqual({ first: [g1.id, g2.id].sort(), second: [] });
      },

    'roleActors.deleteByActor honours createdBefore: far in the past removes nothing, far in the future removes every row':
      async (env) => {
        // Arrange
        const role = makeRole();
        const [p1, p2] = [uuidv7(), uuidv7()];
        await seed(env, {
          roles: [role],
          actors: [
            { projectId: p1, roleId: role.id, actors: [user(ACTOR.U1)] },
            { projectId: p2, roleId: role.id, actors: [user(ACTOR.U1)] },
          ],
        });

        // Act
        const none = await run(env, (ctx) =>
          callRepo<number>(env.repo.roleActors, 'deleteByActor', ctx, user(ACTOR.U1), {
            createdBefore: FAR_PAST,
          }),
        );
        const all = await run(env, (ctx) =>
          callRepo<number>(env.repo.roleActors, 'deleteByActor', ctx, user(ACTOR.U1), {
            createdBefore: FAR_FUTURE,
          }),
        );

        // Assert
        expect({ none, all }).toEqual({ none: 0, all: 2 });
      },

    'grants.deleteByGrantee honours createdBefore: far in the past removes nothing, far in the future removes the grantee’s grants':
      async (env) => {
        // Arrange
        const scheme = makeScheme();
        const grant = makeGrant(scheme.id, { granteeType: 'user', granteeId: ACTOR.U1 });
        const other = makeGrant(scheme.id, { granteeType: 'user', granteeId: ACTOR.U2 });
        await seed(env, { schemes: [scheme], grants: [grant, other] });

        // Act
        const none = await run(env, (ctx) =>
          callRepo<Grant[]>(env.repo.grants, 'deleteByGrantee', ctx, 'user', ACTOR.U1, {
            createdBefore: FAR_PAST,
          }),
        );
        const all = await run(env, (ctx) =>
          callRepo<Grant[]>(env.repo.grants, 'deleteByGrantee', ctx, 'user', ACTOR.U1, {
            createdBefore: FAR_FUTURE,
          }),
        );

        // Assert
        expect({
          none,
          all: all.map((g) => g.id),
          left: (await run(env, (ctx) => env.repo.grants.listForScheme(ctx, scheme.id))).map(
            (g) => g.id,
          ),
        }).toEqual({ none: [], all: [grant.id], left: [other.id] });
      },

    // A7b BL-200 (arch delta-2 MINOR): sahte ile Drizzle aynı sözleşmede — µs sınırı yalnızca Postgres'te
    // (`test/integration/created-at.test.ts`), burada uçlar uzak (iki saat kaynağından bağımsız)
    'grants.residueGranteeIds: users whose user grant in THIS scheme was written before their bound, ordered by id; other scheme, other grantee types, later bounds, other tenant and unbounded users are absent':
      async (env) => {
        // Arrange
        const scheme = makeScheme({ name: 'Source' });
        const other = makeScheme({ name: 'Other' });
        const grants = [
          makeGrant(scheme.id, { granteeType: 'user', granteeId: ACTOR.U2 }),
          makeGrant(scheme.id, { granteeType: 'user', granteeId: ACTOR.U1 }),
          makeGrant(scheme.id, {
            permission: 'worklog.add',
            granteeType: 'user',
            granteeId: ACTOR.U1,
          }),
          makeGrant(scheme.id, { granteeType: 'user', granteeId: ACTOR.U3 }),
          makeGrant(scheme.id, { granteeType: 'group', granteeId: ACTOR.G1 }),
          makeGrant(other.id, { granteeType: 'user', granteeId: ACTOR.G2 }),
        ];
        await seed(env, { schemes: [scheme, other], grants });
        const bounds = [
          { userId: ACTOR.U2, before: asDbInstant(FAR_FUTURE) },
          { userId: ACTOR.U1, before: asDbInstant(FAR_FUTURE) },
          { userId: ACTOR.U3, before: asDbInstant(FAR_PAST) }, // grant'i sınırdan sonra → kalıntı değil
          { userId: ACTOR.G1, before: asDbInstant(FAR_FUTURE) }, // grup grant'i — user değil
          { userId: ACTOR.G2, before: asDbInstant(FAR_FUTURE) }, // başka scheme
        ];

        // Act
        const residue = await run(env, (ctx) =>
          env.repo.grants.residueGranteeIds(ctx, scheme.id, bounds),
        );
        const otherTenant = await env.inTenant(
          (tx) => env.repo.grants.residueGranteeIds(env.ctx(tx), scheme.id, bounds),
          uuidv7(),
        );
        const none = await run(env, (ctx) => env.repo.grants.residueGranteeIds(ctx, scheme.id, []));

        // Assert — tekil, id sıralı (422 mesajı ortamdan bağımsız)
        expect({ residue, otherTenant, none }).toEqual({
          residue: [ACTOR.U1, ACTOR.U2],
          otherTenant: [],
          none: [],
        });
      },

    'grants.insertIfAbsent with an unknown scheme → ValidationError and nothing is written (A2 review)':
      async (env) => {
        // Arrange
        const scheme = makeScheme();
        await seed(env, { schemes: [scheme] });
        const known = makeGrant(scheme.id, { permission: 'project.browse' });
        const orphan = makeGrant('00000000-0000-7000-8000-00000000dead');

        // Act
        const attempt = run(env, (ctx) => env.repo.grants.insertIfAbsent(ctx, [known, orphan]));

        // Assert — Drizzle ham 23503 sızdırmaz; tek INSERT atomik (bilinen grant da yazılmaz)
        await expect(attempt).rejects.toBeInstanceOf(ValidationError);
        expect(await run(env, (ctx) => env.repo.grants.listForScheme(ctx, scheme.id))).toEqual([]);
      },

    // ---------- assignments.count (A6b · BG-30): proje şema ataması tavanının sayacı ----------

    'assignments.count returns the tenant’s assignment rows; a tenant without rows sees 0': async (
      env,
    ) => {
      // Arrange
      const [s1, s2] = [makeScheme({ name: 'S1' }), makeScheme({ name: 'S2' })];
      await seed(env, { schemes: [s1, s2] });
      await assign(env, [
        { projectId: uuidv7(), schemeId: s1.id },
        { projectId: uuidv7(), schemeId: s1.id },
        { projectId: uuidv7(), schemeId: s2.id },
      ]);

      // Act
      const own = await run(env, (ctx) => env.repo.assignments.count(ctx));
      const other = await env.inTenant((tx) => env.repo.assignments.count(env.ctx(tx)), uuidv7());

      // Assert
      expect({ own, other }).toEqual({ own: 3, other: 0 });
    },

    'assignments.upsert of an already-assigned project (other scheme) does not change assignments.count':
      async (env) => {
        // Arrange
        const [s1, s2] = [makeScheme({ name: 'S1' }), makeScheme({ name: 'S2' })];
        const project = uuidv7();
        await seed(env, { schemes: [s1, s2] });
        await assign(env, [
          { projectId: project, schemeId: s1.id },
          { projectId: uuidv7(), schemeId: s1.id },
        ]);

        // Act
        await assign(env, [{ projectId: project, schemeId: s2.id }]);

        // Assert
        expect({
          count: await run(env, (ctx) => env.repo.assignments.count(ctx)),
          moved: await run(env, (ctx) => env.repo.assignments.get(ctx, project)),
        }).toEqual({ count: 2, moved: { schemeId: s2.id, assignedAt: T0 } });
      },

    'assignments.delete decrements assignments.count; deleting an unassigned project leaves it unchanged':
      async (env) => {
        // Arrange
        const scheme = makeScheme({ name: 'S1' });
        const [p1, p2] = [uuidv7(), uuidv7()];
        await seed(env, { schemes: [scheme] });
        await assign(env, [
          { projectId: p1, schemeId: scheme.id },
          { projectId: p2, schemeId: scheme.id },
        ]);

        // Act
        const afterDelete = await run(env, async (ctx) => {
          await env.repo.assignments.delete(ctx, p1);
          return env.repo.assignments.count(ctx);
        });
        const afterNoop = await run(env, async (ctx) => {
          await env.repo.assignments.delete(ctx, uuidv7());
          return env.repo.assignments.count(ctx);
        });

        // Assert
        expect({ afterDelete, afterNoop }).toEqual({ afterDelete: 1, afterNoop: 1 });
      },

    // ---------- uuid harf duyarsızlığı (A6a · BG-37): Postgres `uuid` harf duyarsız; fake aynısını yapmalı ----------

    'roles.findById with the UPPER-case id returns the same role as the lower-case id (BG-37)':
      async (env) => {
        // Arrange
        const role = makeRole({ name: 'QA' });
        await seed(env, { roles: [role] });

        // Act
        const found = await run(env, async (ctx) => ({
          lower: await env.repo.roles.findById(ctx, role.id),
          upper: await env.repo.roles.findById(ctx, role.id.toUpperCase()),
        }));

        // Assert
        expect(found).toEqual({ lower: role, upper: role });
      },

    'schemes.findById with the UPPER-case id returns the same scheme as the lower-case id (BG-37)':
      async (env) => {
        // Arrange
        const scheme = makeScheme({ name: 'Locked' });
        await seed(env, { schemes: [scheme] });

        // Act
        const found = await run(env, async (ctx) => ({
          lower: await env.repo.schemes.findById(ctx, scheme.id),
          upper: await env.repo.schemes.findById(ctx, scheme.id.toUpperCase()),
        }));

        // Assert
        expect(found).toEqual({ lower: scheme, upper: scheme });
      },

    'assignments.get with the UPPER-case project id returns the same assignment as the lower-case id (BG-37)':
      async (env) => {
        // Arrange
        const scheme = makeScheme({ name: 'Assigned' });
        const project = uuidv7();
        await seed(env, { schemes: [scheme] });
        await run(env, (ctx) =>
          env.repo.assignments.upsert(ctx, {
            projectId: project,
            schemeId: scheme.id,
            assignedBy: null,
            at: T0,
          }),
        );

        // Act
        const found = await run(env, async (ctx) => ({
          lower: await env.repo.assignments.get(ctx, project),
          upper: await env.repo.assignments.get(ctx, project.toUpperCase()),
        }));

        // Assert
        const expected = { schemeId: scheme.id, assignedAt: T0 };
        expect(found).toEqual({ lower: expected, upper: expected });
      },

    'roleActors.listForProjectRole with UPPER-case project and role ids returns the same actors (BG-37)':
      async (env) => {
        // Arrange
        const role = makeRole();
        const project = uuidv7();
        await seed(env, {
          roles: [role],
          actors: [
            { projectId: project, roleId: role.id, actors: [user(ACTOR.U1), group(ACTOR.G1)] },
          ],
        });

        // Act
        const found = await run(env, async (ctx) => ({
          lower: await env.repo.roleActors.listForProjectRole(ctx, project, role.id),
          upper: await env.repo.roleActors.listForProjectRole(
            ctx,
            project.toUpperCase(),
            role.id.toUpperCase(),
          ),
        }));

        // Assert
        const expected = [group(ACTOR.G1), user(ACTOR.U1)];
        expect(found).toEqual({ lower: expected, upper: expected });
      },

    'grants.findById with UPPER-case scheme and grant ids returns the same grant (BG-37)': async (
      env,
    ) => {
      // Arrange
      const scheme = makeScheme();
      const grant = makeGrant(scheme.id, { granteeType: 'user', granteeId: ACTOR.U1 });
      await seed(env, { schemes: [scheme], grants: [grant] });

      // Act
      const found = await run(env, async (ctx) => ({
        lower: await env.repo.grants.findById(ctx, scheme.id, grant.id),
        upper: await env.repo.grants.findById(ctx, scheme.id.toUpperCase(), grant.id.toUpperCase()),
      }));

      // Assert
      expect(found).toEqual({ lower: persisted(grant), upper: persisted(grant) });
    },

    // BL-196: harf duyarsızlığı yalnızca `uuid` sütunları için — `jsonb` koşul değerleri ve `text` adlar PG'de harfini korur
    'grants: an uuid-shaped UPPER-case condition value round-trips unchanged (BL-196)': async (
      env,
    ) => {
      // Arrange
      const scheme = makeScheme();
      const statusId = uuidv7().toUpperCase();
      const grant = makeGrant(scheme.id, { condition: [{ field: 'status', in: [statusId] }] });
      await seed(env, { schemes: [scheme], grants: [grant] });

      // Act
      const found = await run(env, (ctx) => env.repo.grants.findById(ctx, scheme.id, grant.id));

      // Assert
      expect(found?.condition).toEqual([{ field: 'status', in: [statusId] }]);
    },

    'roles: an uuid-shaped UPPER-case role name is stored verbatim (BL-196)': async (env) => {
      // Arrange
      const name = uuidv7().toUpperCase();
      const role = makeRole({ name });
      await seed(env, { roles: [role] });

      // Act
      const found = await run(env, (ctx) => env.repo.roles.findById(ctx, role.id));

      // Assert
      expect(found?.name).toBe(name);
    },
  },
);
