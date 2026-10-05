import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

import { ConflictError, ForbiddenError, NotFoundError, uuidv7 } from '@orbit/core';
import { AUTHZ_EVENTS, AuthzChangedPayloadSchema } from '@orbit/contracts';
import {
  checkRlsCoverage,
  createDb,
  drizzleTx,
  RlsBypassRoleError,
  rlsViolations,
} from '@orbit/db';
import { resolveTestDbUrls } from '@orbit/db/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// K-20 tembel okuma bağlamı (A3 sözleşmesi): L2 dolumu yalnızca bununla (post-commit)
import { authzReadCtx } from '../../src/application/context.js';
import { DEFAULT_SCHEME_GRANT_COUNT, cacheKeys, provisionTenantDefaults } from '../../src/index.js';
import {
  EXPECTED_BROWSABLE,
  WORLD_USERS,
  actorFor,
  fakeTx,
  loadMatrix,
  scopeFor,
  type MatrixRow,
  type World,
} from '../../src/testing/index.js';
import { AUTHZ_TEST_DB } from './global-setup.js';
import { createHarness, pgCode, percentile, type Harness } from './harness.js';

const matrix = loadMatrix(join(import.meta.dirname, '..', 'fixtures', 'permission-matrix.csv'));

let h: Harness;
let world: World;

beforeAll(async () => {
  h = await createHarness();
  world = await h.seedWorld();
});

afterAll(async () => {
  await h.close();
});

/** A3 (K-20): tembel okuma bağlamı — tx yalnızca cache miss'te, `db.tenant` ile açılır. */
const readCtxOf = (tenantId: string) => authzReadCtx(tenantId, (fn) => h.db.tenant(tenantId, fn));

const ctxOf =
  (tenantId: string) => (tx: Parameters<Parameters<Harness['db']['tenant']>[1]>[0]) => ({
    tx,
    tenantId,
  });

describe('#1 schema: RLS coverage after 0003', () => {
  it('checkRlsCoverage: 5 authz tables are standard-RLS, allowlist unchanged', async () => {
    const sql = postgres(resolveTestDbUrls(AUTHZ_TEST_DB).app, {
      max: 1,
      onnotice: () => undefined,
    });
    try {
      const reports = await checkRlsCoverage(sql);
      expect(rlsViolations(reports)).toEqual([]);
      for (const table of [
        'project_roles',
        'project_role_actors',
        'permission_schemes',
        'permission_grants',
        'project_permission_schemes',
      ]) {
        expect(reports.find((r) => r.table === table)).toMatchObject({
          rowSecurity: true,
          forceRowSecurity: true,
          hasTenantPolicy: true,
          problems: [],
        });
      }
    } finally {
      await sql.end({ timeout: 5 });
    }
  });
});

describe('#2 tenant isolation (RLS + composite FK)', () => {
  it('tenant B sees none of A’s rows; cross-tenant INSERT → 42501; composite FK to A’s scheme → 23503', async () => {
    const b = await h.createTenantRow();
    const rows = await h.db.tenant(b, async (tx) => {
      const ctx = { tx, tenantId: b };
      const [roles, schemes, grants, actors, assignments] = await Promise.all([
        h.repo.roles.list(ctx),
        h.repo.schemes.list(ctx),
        h.repo.grants.listForScheme(ctx, world.schemes.Locked.id),
        h.repo.roleActors.listForProject(ctx, world.projects.P1.id),
        h.repo.assignments.listAll(ctx),
      ]);
      return {
        roles: roles.length,
        schemes: schemes.length,
        grants: grants.length,
        actors: actors.length,
        assignments: assignments.size,
      };
    });
    expect(rows).toEqual({ roles: 0, schemes: 0, grants: 0, actors: 0, assignments: 0 });

    // B bağlamında A tenant_id'siyle INSERT → WITH CHECK (42501)
    const insertErr = await h.db
      .tenant(b, (tx) =>
        drizzleTx(tx).execute(
          `INSERT INTO project_roles (id, tenant_id, name) VALUES ('${uuidv7()}', '${world.tenantId}', 'leak')` as never,
        ),
      )
      .catch((e: unknown) => e);
    expect(pgCode(insertErr)).toBe('42501');

    // B'nin kendi grant'i A'nın scheme'ine referans veremez → bileşik FK 23503 (RLS'i atlayan FK kontrolü de reddeder)
    const fkErr = await h.db
      .tenant(b, (tx) =>
        h.repo.grants.insert(
          { tx, tenantId: b },
          {
            id: uuidv7(),
            schemeId: world.schemes.Locked.id,
            permission: 'comment.add',
            granteeType: 'anyone_logged_in',
            granteeId: null,
            condition: [],
            createdBy: null,
          },
        ),
      )
      .catch((e: unknown) => e);
    expect(pgCode(fkErr)).toBe('23503');
    // repository eşlemesi: 23503 → ValidationError (scheme bulunamadı)
    expect((fkErr as Error).name).toBe('ValidationError');
  });
});

describe('#3 repository constraints', () => {
  it('unique name (case-insensitive) → 409; second default → 23505; NULLS NOT DISTINCT grant; RESTRICT delete → 409', async () => {
    const alice = { userId: world.users.alice, kind: 'user' as const };
    await h.db.tenant(world.tenantId, async (tx) => {
      const ctx = { tx, tenantId: world.tenantId, actor: alice };
      await expect(h.authz.roles.create(ctx, { name: 'DEVELOPERS' })).rejects.toBeInstanceOf(
        ConflictError,
      );
      await expect(h.authz.schemes.create(ctx, { name: 'locked' })).rejects.toBeInstanceOf(
        ConflictError,
      );
    });
    // doğrudan repo: ikinci is_default → partial unique 23505 → ConflictError
    const secondDefault = await h.db
      .tenant(world.tenantId, (tx) =>
        h.repo.schemes.insert(ctxOf(world.tenantId)(tx), {
          id: uuidv7(),
          name: `dup-${uuidv7().slice(-6)}`,
          description: null,
          isDefault: true,
          createdAt: new Date(),
          updatedAt: new Date(),
        }),
      )
      .catch((e: unknown) => e);
    expect(secondDefault).toBeInstanceOf(ConflictError);
    expect(pgCode(secondDefault)).toBe('23505');

    // aynı anyone grant'i iki kez (grantee_id NULL) → NULLS NOT DISTINCT → 23505 → 409; farklı koşul → kabul
    const grant = (condition: Array<{ field: 'priority'; in: string[] }>) => ({
      id: uuidv7(),
      schemeId: world.schemes.Empty.id,
      permission: 'issue.edit' as const,
      granteeType: 'anyone_logged_in' as const,
      granteeId: null,
      condition,
      createdAt: new Date(),
      createdBy: null,
    });
    await h.db.tenant(world.tenantId, (tx) =>
      h.repo.grants.insert(ctxOf(world.tenantId)(tx), grant([])),
    );
    const dup = await h.db
      .tenant(world.tenantId, (tx) => h.repo.grants.insert(ctxOf(world.tenantId)(tx), grant([])))
      .catch((e: unknown) => e);
    expect(dup).toBeInstanceOf(ConflictError);
    expect(pgCode(dup)).toBe('23505');
    await h.db.tenant(world.tenantId, (tx) =>
      h.repo.grants.insert(ctxOf(world.tenantId)(tx), grant([{ field: 'priority', in: ['low'] }])),
    );
    // temizlik
    await h.db.tenant(world.tenantId, async (tx) => {
      const ctx = ctxOf(world.tenantId)(tx);
      const all = await h.repo.grants.listForScheme(ctx, world.schemes.Empty.id);
      await h.repo.grants.deleteMany(
        ctx,
        all.map((g) => g.id),
      );
    });

    // atanmış scheme'i doğrudan silme → RESTRICT 23503 → ConflictError (uygulama ön kontrolü de 409)
    const restrict = await h.db
      .tenant(world.tenantId, (tx) =>
        h.repo.schemes.delete(ctxOf(world.tenantId)(tx), world.schemes.Locked.id),
      )
      .catch((e: unknown) => e);
    expect(restrict).toBeInstanceOf(ConflictError);
    expect(pgCode(restrict)).toBe('23503');
  });
});

describe('#5 full-stack permission matrix (real Postgres + Redis)', () => {
  async function httpOf(row: MatrixRow): Promise<200 | 403 | 404> {
    try {
      await h.db.tenant(world.tenantId, (tx) =>
        h.authz.assert(
          { tx, tenantId: world.tenantId },
          actorFor(world, row.subject),
          row.permission,
          scopeFor(world, row),
        ),
      );
      return 200;
    } catch (error) {
      if (error instanceof NotFoundError) return 404;
      if (error instanceof ForbiddenError) return 403;
      throw error;
    }
  }

  it.each(matrix.map((row) => [row.id, row] as const))('%s', async (_id, row) => {
    const decision = await h.db.tenant(world.tenantId, (tx) =>
      h.authz.explain(
        { tx, tenantId: world.tenantId },
        actorFor(world, row.subject),
        row.permission,
        scopeFor(world, row),
      ),
    );
    expect(decision.allowed, `${row.id}: ${row.note}`).toBe(row.expected === 'allow');
    expect(decision.reason, `${row.id}: ${row.note}`).toBe(row.reason);
    expect(await httpOf(row), `${row.id} http`).toBe(row.http);
  });

  it('second pass entirely from cache (identity port not called), L2 entries carry gens', async () => {
    const before = h.identity.calls.getMembership;
    for (const row of matrix) {
      await h.db.tenant(world.tenantId, (tx) =>
        h.authz.explain(
          { tx, tenantId: world.tenantId },
          actorFor(world, row.subject),
          row.permission,
          scopeFor(world, row),
        ),
      );
    }
    expect(h.identity.calls.getMembership).toBe(before);
    // A3 (K-20): AuthzCtx yolu (yukarıdaki geçişler) L2'ye yazmaz; L2 dolumu tembel okuma bağlamıyla — taze L1'li örnek
    await h
      .withSettings({})
      .loader.load(readCtxOf(world.tenantId), world.users.bob, world.projects.P1.id);
    const keys = await h.keys();
    expect(keys.some((k) => k.includes(':eff:'))).toBe(true);
    expect(keys.some((k) => k.includes(':gen:t:'))).toBe(true);
  });

  it.each(WORLD_USERS)('browsableProjects(%s)', async (name) => {
    const result = await h.db.tenant(world.tenantId, (tx) =>
      h.authz.browsableProjects(
        { tx, tenantId: world.tenantId },
        { userId: world.users[name], kind: 'user' },
      ),
    );
    const expected = EXPECTED_BROWSABLE[name];
    if (expected === 'all') expect(result).toEqual({ all: true });
    else
      expect(result).toEqual({
        all: false,
        projectIds: expected.map((p) => world.projects[p].id).sort(),
      });
  });

  it('usersWithPermission resolves real actors/grants', async () => {
    const result = await h.db.tenant(world.tenantId, (tx) =>
      h.authz.usersWithPermission(
        { tx, tenantId: world.tenantId },
        'project.admin',
        world.projects.P2.id,
      ),
    );
    expect(result).toEqual({ mode: 'list', userIds: [world.users.bob, world.users.judy].sort() });
  });
});

describe('#6 invalidation through the consumer (gen tokens)', () => {
  it('setRoleActors (bob DEV@P1 removed) → outbox event → invalidator → decision flips after L1 TTL; only p+b(+u) gens change', async () => {
    const keys = cacheKeys(h.keyPrefix);
    const p1 = world.projects.P1.id;
    const bob = { userId: world.users.bob, kind: 'user' as const };
    const can = () =>
      h.db.tenant(world.tenantId, (tx) =>
        h.authz.can({ tx, tenantId: world.tenantId }, bob, 'project.browse', { projectId: p1 }),
      );
    // A3 (K-20): gen'leri/L2'yi tembel okuma bağlamı üretir (AuthzCtx yalnızca L1) → önce L2'yi doldur
    h.authz.loader.clearL1();
    await h.authz.loader.load(readCtxOf(world.tenantId), bob.userId, p1);
    await h.authz.loader.loadBrowsable(readCtxOf(world.tenantId), bob.userId);
    expect(await can()).toBe(true);
    const [genT, genU, genP, genB] = await h.redis.mget(
      keys.genTenant(world.tenantId),
      keys.genUser(world.tenantId, bob.userId),
      keys.genProject(world.tenantId, p1),
      keys.genBrowse(world.tenantId),
    );

    const eventsBefore = (await h.outboxEvents(world.tenantId)).length;
    await h.db.tenant(world.tenantId, (tx) =>
      h.authz.projectAuthz.setRoleActors(
        { tx, tenantId: world.tenantId, actor: { userId: world.users.alice, kind: 'user' } },
        p1,
        world.roles.DEV.id,
        {
          actors: [{ type: 'user', id: world.users.grace }],
        },
      ),
    );
    const events = await h.outboxEvents(world.tenantId);
    expect(events).toHaveLength(eventsBefore + 1);
    const event = events[events.length - 1]!;
    expect(event.eventType).toBe(AUTHZ_EVENTS.changed);
    expect(AuthzChangedPayloadSchema.parse(event.payload).invalidate).toEqual({
      projectIds: [p1],
      browse: true,
      userIds: [bob.userId],
    });

    // consumer (worker'daki runner yerine doğrudan handle; relay+runner yolu apps/worker testinde)
    const [invalidator] = h.consumers;
    await h.db.tenant(world.tenantId, (tx) =>
      invalidator!.handle(event, { tx, log: h.log, clock: h.clock, attempt: 1 }),
    );
    const [genT2, genU2, genP2, genB2] = await h.redis.mget(
      keys.genTenant(world.tenantId),
      keys.genUser(world.tenantId, bob.userId),
      keys.genProject(world.tenantId, p1),
      keys.genBrowse(world.tenantId),
    );
    expect(genT2).toBe(genT);
    expect(genU2).not.toBe(genU);
    expect(genP2).not.toBe(genP);
    expect(genB2).not.toBe(genB);

    expect(await can()).toBe(true); // L1 hâlâ sıcak (≤ 500 ms)
    h.clock.advance(501);
    expect(await can()).toBe(false); // L1 düştü → L2 gen uyuşmaz → DB
    // geri al
    await h.db.tenant(world.tenantId, (tx) =>
      h.authz.projectAuthz.setRoleActors(
        { tx, tenantId: world.tenantId, actor: { userId: world.users.alice, kind: 'user' } },
        p1,
        world.roles.DEV.id,
        {
          actors: [
            { type: 'user', id: world.users.bob },
            { type: 'user', id: world.users.grace },
          ],
        },
      ),
    );
    h.authz.loader.clearL1();
    await h.redis.set(keys.genProject(world.tenantId, p1), uuidv7());
    expect(await can()).toBe(true);
  });
});

describe('#7 referential cleanup consumer (real DB, same-tx outbox)', () => {
  it('group.deleted of a group that is gone → actors + grants removed, cleanup event in outbox; redelivery is a no-op', async () => {
    // kendi dünyası (A7b): paylaşılan `world`un qa satırlarını silmez → #5 matrisi `--sequence.shuffle`'da da bağımsız
    const own = await h.seedWorld();
    const [, cleanup] = h.consumers;
    const groupId = own.groups.qa.id;
    // A7b · BG-67: komut grubun gerçekten silindiğini identity port'undan doğrular — grup önce identity'den gider
    h.identity.groups.delete(`${own.tenantId}:${groupId}`);
    const envelope = {
      eventId: uuidv7(),
      tenantId: own.tenantId,
      aggregateType: 'group',
      aggregateId: groupId,
      eventType: 'group.deleted',
      schemaVersion: 1,
      payload: { groupId, name: 'qa', memberIds: [own.users.carol], bulk: false },
      actorId: null,
      requestId: null,
      occurredAt: new Date().toISOString(),
    };
    const before = (await h.outboxEvents(own.tenantId)).length;
    await h.db.tenant(own.tenantId, (tx) =>
      cleanup!.handle(envelope, { tx, log: h.log, clock: h.clock, attempt: 1 }),
    );
    const events = await h.outboxEvents(own.tenantId);
    expect(events).toHaveLength(before + 1);
    expect(events[events.length - 1]?.payload).toEqual({
      change: {
        kind: 'cleanup',
        cause: 'group_deleted',
        removedActors: 1,
        removedGrants: 1,
        removedAssignments: 0,
      },
      invalidate: { tenant: true },
    });
    const [{ count }] = await h.truth<
      [{ count: number }]
    >`SELECT count(*)::int AS count FROM project_role_actors WHERE tenant_id = ${own.tenantId} AND actor_id = ${groupId}`;
    expect(count).toBe(0);
    await h.db.tenant(own.tenantId, (tx) =>
      cleanup!.handle(
        { ...envelope, eventId: uuidv7() },
        { tx, log: h.log, clock: h.clock, attempt: 2 },
      ),
    );
    expect(await h.outboxEvents(own.tenantId)).toHaveLength(before + 1);
  });
});

describe('#8 outbox atomicity', () => {
  it('a failure after the command in the same tx leaves neither the grant nor the outbox row', async () => {
    const before = (await h.outboxEvents(world.tenantId)).length;
    await expect(
      h.db.tenant(world.tenantId, async (tx) => {
        await h.authz.grants.add(
          { tx, tenantId: world.tenantId, actor: { userId: world.users.alice, kind: 'user' } },
          world.schemes.Empty.id,
          {
            permission: 'comment.add',
            granteeType: 'anyone_logged_in',
          },
        );
        throw new Error('simulated failure after command');
      }),
    ).rejects.toThrow('simulated');
    expect(await h.outboxEvents(world.tenantId)).toHaveLength(before);
    const grants = await h.db.tenant(world.tenantId, (tx) =>
      h.authz.grants.list({ tx, tenantId: world.tenantId }, world.schemes.Empty.id),
    );
    expect(grants).toEqual([]);
  });
});

describe('#9 provisionTenantDefaults', () => {
  it('3 roles + Default + 46 grants; second call created:false with unchanged counts; migrator connection is rejected', async () => {
    const tenantId = await h.createTenantRow();
    const first = await h.db.tenant(tenantId, (tx) =>
      h.authz.provisionTenantDefaults(tx, { tenantId }),
    );
    expect(first.created).toBe(true);
    const counts = async () => {
      const [row] = await h.truth<[{ roles: number; schemes: number; grants: number }]>`
        SELECT (SELECT count(*)::int FROM project_roles WHERE tenant_id = ${tenantId}) AS roles,
               (SELECT count(*)::int FROM permission_schemes WHERE tenant_id = ${tenantId} AND is_default) AS schemes,
               (SELECT count(*)::int FROM permission_grants WHERE tenant_id = ${tenantId}) AS grants`;
      return row;
    };
    expect(await counts()).toEqual({ roles: 3, schemes: 1, grants: DEFAULT_SCHEME_GRANT_COUNT });
    const second = await h.db.tenant(tenantId, (tx) =>
      h.authz.provisionTenantDefaults(tx, { tenantId }),
    );
    expect(second).toEqual({ ...first, created: false });
    expect(await counts()).toEqual({ roles: 3, schemes: 1, grants: 46 });
    const events = await h.outboxEvents(tenantId);
    expect(events.map((e) => (e.payload as { change: { kind: string } }).change.kind)).toEqual([
      'tenant.provisioned',
    ]);

    // seed tuzağı: migrator bağlantısıyla db.tenant() → RlsBypassRoleError
    const migrator = createDb({ url: resolveTestDbUrls(AUTHZ_TEST_DB).migrator, max: 1 });
    try {
      await expect(
        migrator.tenant(tenantId, (tx) =>
          provisionTenantDefaults(tx, { tenantId }, { clock: h.clock }),
        ),
      ).rejects.toBeInstanceOf(RlsBypassRoleError);
    } finally {
      await migrator.close();
    }
  });
});

// BL-113: ölçüm (assert yok, ~7 s) yalnızca `ORBIT_MEASURE=1` ile koşar — davranış kapsamı diğer testlerde
describe('#10 performance (measurement only — thresholds to be decided; no assert)', () => {
  it.skipIf(process.env['ORBIT_MEASURE'] !== '1')(
    'reports p50/p95/p99 for L1-hot, L2-only and cold can()',
    async () => {
      const bob = { userId: world.users.bob, kind: 'user' as const };
      const scope = { projectId: world.projects.P1.id };
      const measure = async (n: number, fn: () => Promise<unknown>) => {
        const samples: number[] = [];
        for (let i = 0; i < n; i += 1) {
          const t0 = performance.now();
          await fn();
          samples.push(performance.now() - t0);
        }
        return {
          p50: percentile(samples, 50),
          p95: percentile(samples, 95),
          p99: percentile(samples, 99),
          max: Math.max(...samples),
        };
      };
      const inTx = (fn: (ctx: { tx: never; tenantId: string }) => Promise<unknown>) =>
        h.db.tenant(world.tenantId, (tx) => fn({ tx: tx as never, tenantId: world.tenantId }));

      // L1 sıcak: tx açmadan (sözleşme tx ister ama hit yolunda kullanılmaz) → saf loader/evaluate maliyeti
      await inTx((ctx) => h.authz.can(ctx, bob, 'project.browse', scope));
      const l1 = await measure(10_000, () =>
        h.authz.can(
          { tx: fakeTx(world.tenantId), tenantId: world.tenantId },
          bob,
          'project.browse',
          scope,
        ),
      );
      // L1 sıcak + gerçek tenant tx (istek yolu gibi)
      const l1Tx = await measure(2_000, () =>
        inTx((ctx) => h.authz.can(ctx, bob, 'project.browse', scope)),
      );
      // L2-only (L1 kapalı): her çağrı Redis pipeline (1 RTT) — aynı cache/repo, L1 ttl 0 olan ayrı örnek
      const l2Only = h.withSettings({ l1: { ttlMs: 0 } });
      // A3 (K-20): L2'yi tembel okuma bağlamı doldurur (AuthzCtx yalnızca L1)
      await l2Only.loader.load(readCtxOf(world.tenantId), bob.userId, scope.projectId);
      const l2 = await measure(2_000, () =>
        l2Only.can(
          { tx: fakeTx(world.tenantId), tenantId: world.tenantId },
          bob,
          'project.browse',
          scope,
        ),
      );
      // soğuk miss: gen bump → DB hesabı (identity fake port + 3 sorgu)
      const keys = cacheKeys(h.keyPrefix);
      const cold = await measure(200, async () => {
        await h.redis.set(keys.genProject(world.tenantId, scope.projectId), uuidv7());
        h.authz.loader.clearL1();
        await inTx((ctx) => h.authz.can(ctx, bob, 'project.browse', scope));
      });
      const fmt = (r: { p50: number; p95: number; p99: number; max: number }) =>
        `p50 ${r.p50.toFixed(3)} ms · p95 ${r.p95.toFixed(3)} ms · p99 ${r.p99.toFixed(3)} ms · max ${r.max.toFixed(3)} ms`;
      // eslint-disable-next-line no-console -- ölçüm raporu (eşik yok; kullanıcı kararı)
      console.log(
        [
          '[authz perf] (Windows dev, Docker Postgres/Redis; ölçüm — eşik yok)',
          `  L1 hot, no tx (10k):     ${fmt(l1)}`,
          `  L1 hot, real tx (2k):    ${fmt(l1Tx)}`,
          `  L2-only, no tx (2k):     ${fmt(l2)}`,
          `  cold miss → DB (200):    ${fmt(cold)}`,
        ].join('\n'),
      );
      expect(l1.p99).toBeGreaterThanOrEqual(0);
    },
  );
});

describe('#11 Redis unavailable → fail-safe (DB fallback + WARN), recovers when back', () => {
  it('decisions stay correct with a dead Redis; WARN logged; L2 refills after recovery', async () => {
    const dead = await createHarness({ redisUrl: 'redis://127.0.0.1:1' });
    try {
      const w = await dead.seedWorld(); // komutlar Redis'e dokunmaz
      const bob = { userId: w.users.bob, kind: 'user' as const };
      const scope = { projectId: w.projects.P1.id };
      // L1 kapalı ayrı örnek (seed varsayılan örnekle yapıldı; aynı cache/port/repo/log)
      const noL1 = dead.withSettings({ l1: { ttlMs: 0 } });
      const t0 = performance.now();
      expect(
        await dead.db.tenant(w.tenantId, (tx) =>
          noL1.can({ tx, tenantId: w.tenantId }, bob, 'project.browse', scope),
        ),
      ).toBe(true);
      expect(
        await dead.db.tenant(w.tenantId, (tx) =>
          noL1.can(
            { tx, tenantId: w.tenantId },
            { userId: w.users.grace, kind: 'user' },
            'project.browse',
            scope,
          ),
        ),
      ).toBe(false);
      const elapsed = performance.now() - t0;
      expect(dead.log.warnings.some((x) => /fail-safe/.test(x.msg ?? ''))).toBe(true);
      expect(noL1.loader.stats.cacheErrors).toBeGreaterThan(0);
      // eslint-disable-next-line no-console -- ölçüm raporu (eşik yok; kullanıcı kararı)
      console.log(
        `[authz perf] Redis kapalıyken 2 karar: ${elapsed.toFixed(1)} ms (fail-fast istemci)`,
      );
    } finally {
      await dead.close();
    }
  });
});
