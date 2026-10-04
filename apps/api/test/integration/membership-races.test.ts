import { uuidv7 } from '@orbit/core';
import type { TenantTx } from '@orbit/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  backendPid,
  createCrossModuleStack,
  createTenantWorld,
  deferred,
  inviteUser,
  outcomeKind,
  purgeTenant,
  referenceRows,
  runCleanupForLatest,
  sqlState,
  track,
  untilSettledOrBlocked,
  type CrossModuleStack,
  type Outcome,
  type TenantWorld,
} from './cross-module-stack.js';

/**
 * A7b · BG-66 / BG-68 kökü (db-specialist E3) — authz'nin grant/aktör yazımı ↔ identity'nin üye/grup silmesi, GERÇEK
 * iki modül aynı Postgres'te. A7b öncesi authz aktörü/grantee'yi kilitsiz okuyordu; silme commit edip cleanup henüz
 * yazılmamış satırı göremeyince yetim satır kalıyordu. Artık her grant/aktör yazımı (grants.add / replace, setRoleActors,
 * schemes.create copyFrom, initProject) referansları toplu `groupsExist` → `getMemberships` ile FOR KEY SHARE sabitler
 * (G KS → M KS); removeMember / deleteGroup FOR UPDATE ile bekler. İki sırada da ya authz başarılı (silme onu bekler,
 * cleanup sonra görür) ya 422 — yetim 0, 40P01 yok.
 *
 * Kapı (sleep yok): authz'ye giden identity read port'u dekoratörle sarılır; hedef id'li toplu çağrı DÖNDÜKTEN sonra
 * (KS kilidi tutulurken) authz tx'i `release()`'e kadar durur. Karşı oturum ayrı havuzda; ilerleme koşulu = karşı
 * promise'in bitmesi YA DA backend'inin `pg_blocking_pids`'te görünmesi (hangisi önce). Cleanup, silme commit'inin
 * hemen ardından (worker'ın en hızlı hâli) gerçek outbox event'iyle koşar.
 */

type AuthzCtxOf = ReturnType<TenantWorld['authzCtx']>;

interface Seeded {
  ref: { type: 'user' | 'group'; id: string };
  /** authz yazımının hedef şeması (varsayılan ya da tohumda yaratılan). */
  schemeId: string;
}

interface RaceTarget {
  label: string;
  /** Kapının bağlandığı port metodu: referansı FOR KEY SHARE ile sabitleyen toplu çağrı. */
  methods: readonly string[];
  seed(world: TenantWorld): Promise<Seeded>;
  authzWrite(world: TenantWorld, ctx: AuthzCtxOf, seeded: Seeded): Promise<unknown>;
  identityDelete(world: TenantWorld, tx: TenantTx, refId: string): Promise<void>;
  cleanupEvent: string;
}

describe('A7b E3: authz grant/actor write racing identity removal leaves no orphan (real identity + authz, real Postgres)', () => {
  let stack: CrossModuleStack;
  const worlds: TenantWorld[] = [];

  beforeAll(() => {
    stack = createCrossModuleStack({ name: 'races' });
  });
  afterAll(async () => {
    for (const world of worlds) await purgeTenant(stack, world);
    await stack.close();
  });

  const newWorld = async () => {
    const world = await createTenantWorld(stack);
    worlds.push(world);
    return world;
  };

  const USER_METHODS = ['getMemberships'] as const;
  const GROUP_METHODS = ['groupsExist'] as const;

  const seedUser = async (world: TenantWorld): Promise<Seeded> => ({
    ref: { type: 'user', id: await inviteUser(stack, world, 'u') },
    schemeId: world.defaultSchemeId,
  });
  const seedGroup = async (world: TenantWorld): Promise<Seeded> => {
    const group = await stack.db.tenant(world.tenantId, (tx) =>
      stack.identity.groups.create(world.idCtx(tx), { name: `g-${uuidv7().slice(-8)}` }),
    );
    return { ref: { type: 'group', id: group.id }, schemeId: world.defaultSchemeId };
  };
  const removeUser: RaceTarget['identityDelete'] = (world, tx, userId) =>
    stack.identity.members.remove(world.idCtx(tx), userId);
  const deleteGroup: RaceTarget['identityDelete'] = (world, tx, groupId) =>
    stack.identity.groups.delete(world.idCtx(tx), groupId);
  const userGrant = (userId: string) =>
    ({ permission: 'issue.delete', granteeType: 'user', granteeId: userId }) as const;

  const targets: RaceTarget[] = [
    {
      label: 'grants.add (grantee user U) vs removeMember(U)',
      methods: USER_METHODS,
      seed: seedUser,
      authzWrite: (_world, ctx, { ref, schemeId }) =>
        stack.authz.grants.add(ctx, schemeId, userGrant(ref.id)),
      identityDelete: removeUser,
      cleanupEvent: 'tenant_member.removed',
    },
    {
      label: 'setRoleActors (actor U) vs removeMember(U)',
      methods: USER_METHODS,
      seed: seedUser,
      authzWrite: (world, ctx, { ref }) =>
        stack.authz.projectAuthz.setRoleActors(ctx, uuidv7(), world.roleIds.developer, {
          actors: [{ type: 'user', id: ref.id }],
        }),
      identityDelete: removeUser,
      cleanupEvent: 'tenant_member.removed',
    },
    {
      label: 'grants.add (grantee group G) vs deleteGroup(G)',
      methods: GROUP_METHODS,
      seed: seedGroup,
      authzWrite: (_world, ctx, { ref, schemeId }) =>
        stack.authz.grants.add(ctx, schemeId, {
          permission: 'issue.delete',
          granteeType: 'group',
          granteeId: ref.id,
        }),
      identityDelete: deleteGroup,
      cleanupEvent: 'group.deleted',
    },
    {
      // hedef: tohumda yaratılan boş şema (varsayılanın grant'leri replace ile silinmesin)
      label: 'grants.replace (grantee user U) vs removeMember(U)',
      methods: USER_METHODS,
      seed: async (world) => {
        const { ref } = await seedUser(world);
        const scheme = await stack.db.tenant(world.tenantId, (tx) =>
          stack.authz.schemes.create(world.authzCtx(tx), { name: 'replace-target' }),
        );
        return { ref, schemeId: scheme.id };
      },
      authzWrite: (_world, ctx, { ref, schemeId }) =>
        stack.authz.grants.replace(ctx, schemeId, { grants: [userGrant(ref.id)] }),
      identityDelete: removeUser,
      cleanupEvent: 'tenant_member.removed',
    },
    {
      label: 'setRoleActors (actor group G) vs deleteGroup(G)',
      methods: GROUP_METHODS,
      seed: seedGroup,
      authzWrite: (world, ctx, { ref }) =>
        stack.authz.projectAuthz.setRoleActors(ctx, uuidv7(), world.roleIds.developer, {
          actors: [{ type: 'group', id: ref.id }],
        }),
      identityDelete: deleteGroup,
      cleanupEvent: 'group.deleted',
    },
    {
      // kaynak: varsayılan şema + U'ya user grant (tohum); kopya U'yu sabitler
      label: 'schemes.create copyFrom (source grantee user U) vs removeMember(U)',
      methods: USER_METHODS,
      seed: async (world) => {
        const seeded = await seedUser(world);
        await stack.db.tenant(world.tenantId, (tx) =>
          stack.authz.grants.add(world.authzCtx(tx), seeded.schemeId, userGrant(seeded.ref.id)),
        );
        return seeded;
      },
      authzWrite: (_world, ctx, { schemeId }) =>
        stack.authz.schemes.create(ctx, { name: 'copy', copyFromSchemeId: schemeId }),
      identityDelete: removeUser,
      cleanupEvent: 'tenant_member.removed',
    },
    {
      label: 'initProject (creator U) vs removeMember(U)',
      methods: USER_METHODS,
      seed: seedUser,
      authzWrite: (_world, ctx, { ref }) =>
        stack.authz.projectAuthz.initProject(ctx, { projectId: uuidv7(), creatorId: ref.id }),
      identityDelete: removeUser,
      cleanupEvent: 'tenant_member.removed',
    },
  ];

  interface RaceResult {
    authz: Outcome<unknown>;
    identity: Outcome<unknown>;
    /** Kapı anında karşı tarafın durumu: `settled` = beklemeden bitti, `blocked` = kilit bekliyor. */
    peerState: 'settled' | 'blocked';
    gatedOn: string;
  }

  /** Sıra 1: authz önce okur (kapıda durur) → identity silmeyi dener (+ commit'ten hemen sonra cleanup). */
  async function authzFirst(
    world: TenantWorld,
    target: RaceTarget,
    seeded: Seeded,
  ): Promise<RaceResult> {
    const refId = seeded.ref.id;
    const gate = stack.gate.arm(target.methods, refId);
    const authz = track(
      stack.peer.tenant(world.tenantId, (tx) =>
        target.authzWrite(world, world.authzCtx(tx), seeded),
      ),
    );
    const gatedOn = await Promise.race([
      gate.reached,
      authz.done.then((o) => `authz bitti, kapıya gelmedi: ${outcomeKind(o)}`),
    ]);
    const identityPid = deferred<number>();
    const identity = track(
      stack.db
        .tenant(world.tenantId, async (tx) => {
          identityPid.resolve(await backendPid(tx));
          await target.identityDelete(world, tx, refId);
        })
        .then(() => runCleanupForLatest(stack, world.tenantId, target.cleanupEvent, refId)),
    );
    let peerState: RaceResult['peerState'];
    try {
      peerState = await untilSettledOrBlocked(stack, identity, identityPid.promise);
    } finally {
      gate.release();
    }
    return { authz: await authz.done, identity: await identity.done, peerState, gatedOn };
  }

  /** Sıra 2: identity önce siler (commit'i tutulur) → authz okur; authz bitince ya da kilit bekleyince identity commit. */
  async function identityFirst(
    world: TenantWorld,
    target: RaceTarget,
    seeded: Seeded,
  ): Promise<RaceResult> {
    const refId = seeded.ref.id;
    const deleted = deferred();
    const commit = deferred();
    const identity = track(
      stack.db
        .tenant(world.tenantId, async (tx) => {
          await target.identityDelete(world, tx, refId);
          deleted.resolve();
          await commit.promise;
        })
        .then(() => runCleanupForLatest(stack, world.tenantId, target.cleanupEvent, refId)),
    );
    await Promise.race([deleted.promise, identity.done]);
    const authzPid = deferred<number>();
    const authz = track(
      stack.peer.tenant(world.tenantId, async (tx) => {
        authzPid.resolve(await backendPid(tx));
        return target.authzWrite(world, world.authzCtx(tx), seeded);
      }),
    );
    let peerState: RaceResult['peerState'];
    try {
      peerState = await untilSettledOrBlocked(stack, authz, authzPid.promise);
    } finally {
      commit.resolve();
    }
    return { authz: await authz.done, identity: await identity.done, peerState, gatedOn: '-' };
  }

  /** Sıra + beklenen kapı: authz önce → kapı hedefin toplu sabitleme çağrısında; identity önce → kapı kurulmaz. */
  const orders = [
    ['authz reads first', authzFirst, (target: RaceTarget) => target.methods[0]],
    ['identity deletes first', identityFirst, () => '-'],
  ] as const;

  for (const target of targets) {
    for (const [orderLabel, run, expectedGate] of orders) {
      it(`${target.label} — ${orderLabel}: no orphan actor/grant remains, authz ends fulfilled or 422, no 40P01`, async () => {
        // Arrange
        const world = await newWorld();
        const seeded = await target.seed(world);
        const { ref } = seeded;

        // Act
        const result = await run(world, target, seeded);

        // Assert
        const rows = await referenceRows(stack, world.tenantId, ref);
        const summary = `kapı: ${result.gatedOn} · karşı taraf: ${result.peerState} · authz: ${outcomeKind(result.authz)} · identity: ${outcomeKind(result.identity)} · satırlar: ${JSON.stringify(rows)}`;
        expect(
          [result.authz, result.identity].map((o) =>
            o.status === 'rejected' ? sqlState(o.reason) : null,
          ),
          summary,
        ).not.toContain('40P01');
        expect(result.gatedOn, summary).toBe(expectedGate(target));
        expect(outcomeKind(result.identity), summary).toBe('fulfilled');
        expect(['fulfilled', '422'], summary).toContain(outcomeKind(result.authz));
        expect(rows, summary).toEqual({ members: 0, actors: 0, grants: 0 });
      });
    }
  }
});
