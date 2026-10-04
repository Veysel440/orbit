import { drizzleTx, type TenantTx } from '@orbit/db';
import { ValidationError, uuidv7 } from '@orbit/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  backendPid,
  createCrossModuleStack,
  createTenantWorld,
  deferred,
  inviteUser,
  outboxEvents,
  outcomeKind,
  purgeTenant,
  referenceRows,
  runCleanup,
  runCleanupForLatest,
  track,
  untilSettledOrBlocked,
  type CrossModuleStack,
  type Outcome,
  type TenantWorld,
} from './cross-module-stack.js';

/**
 * A7b · BG-68 — yeniden davette eski aktör/grant kalıntısı, GERÇEK identity + authz (aynı Postgres) ve worker'ın
 * `authz.referential-cleanup` consumer'ı (gerçek outbox event'iyle, `createAuthzConsumers({ …, identity })`).
 * Sözleşme (a7b-spec "authz — cleanup"): `member_removed` / `member_invited` uzlaştırmadır — event yalnızca tetikler,
 * sınır DB durumundan: üyelik yoksa kullanıcının tüm user-aktör/grant satırları, üyelik varsa yalnızca
 * `created_at < since` (since = `tenant_members.created_at`, DB `clock_timestamp()`) olanlar silinir. Consumer
 * `tenant_member.invited`'a abone olur.
 *
 * Bugün: `tenant_member.invited` dinlenmez → eski Administrators aktörü geri gelir; geç oynatılan
 * `tenant_member.removed` kullanıcının davetten SONRAKİ atamalarını da siler (`docs/events.md` "Sıra ve kapsam").
 * Saat sınırı (S2): uygulama saati (FixedClock 2000 / 2100) sonucu değiştirmez — üç `created_at` de DB saatinden.
 */

const REMOVED = 'tenant_member.removed';
const INVITED = 'tenant_member.invited';

describe('A7b BG-68: re-invite reconciles leftover actor/grant rows (real identity + authz + cleanup consumer)', () => {
  let stack: CrossModuleStack;
  const worlds: TenantWorld[] = [];

  beforeAll(() => {
    stack = createCrossModuleStack({ name: 'reinvite' });
  });
  afterAll(async () => {
    for (const world of worlds) await purgeTenant(stack, world);
    await stack.close();
  });

  const newWorld = async (s: CrossModuleStack = stack) => {
    const world = await createTenantWorld(s);
    worlds.push(world);
    return world;
  };

  /** Projeyi bilinen yapar (stub port: atamalı uuid) + U'yu verilen rolün aktörü yapar. */
  async function assignRole(
    s: CrossModuleStack,
    world: TenantWorld,
    projectId: string,
    roleId: string,
    userId: string,
  ): Promise<void> {
    await s.db.tenant(world.tenantId, async (tx) => {
      await s.authz.projectAuthz.assignScheme(world.authzCtx(tx), projectId, {
        schemeId: world.defaultSchemeId,
      });
      await s.authz.projectAuthz.setRoleActors(world.authzCtx(tx), projectId, roleId, {
        actors: [{ type: 'user', id: userId }],
      });
    });
  }

  async function grantToUser(
    s: CrossModuleStack,
    world: TenantWorld,
    permission: 'project.admin' | 'issue.delete' | 'board.manage',
    userId: string,
  ): Promise<void> {
    await s.db.tenant(world.tenantId, (tx) =>
      s.authz.grants.add(world.authzCtx(tx), world.defaultSchemeId, {
        permission,
        granteeType: 'user',
        granteeId: userId,
      }),
    );
  }

  const activate = (s: CrossModuleStack, world: TenantWorld, userId: string) =>
    s.db.tenant(world.tenantId, (tx) => s.identity.members.activate(world.idCtx(tx), userId));
  const remove = (s: CrossModuleStack, world: TenantWorld, userId: string) =>
    s.db.tenant(world.tenantId, (tx) => s.identity.members.remove(world.idCtx(tx), userId));
  const reinvite = (s: CrossModuleStack, world: TenantWorld, label: string) =>
    s.db.tenant(world.tenantId, (tx) =>
      s.identity.members.invite(world.idCtx(tx), { email: world.email(label), name: label }),
    );
  const canAdmin = (s: CrossModuleStack, world: TenantWorld, userId: string, projectId: string) =>
    s.db.tenant(world.tenantId, (tx) =>
      s.authz.can({ tx, tenantId: world.tenantId }, { userId, kind: 'user' }, 'project.admin', {
        projectId,
      }),
    );

  /** U'nun bir projedeki (proje × rol) user-aktör satırı ve bir izindeki user-grant satırı (gerçek durum). */
  async function rowsOf(
    s: CrossModuleStack,
    world: TenantWorld,
    userId: string,
    projectId: string,
    permission: string,
  ): Promise<{ actor: number; grant: number }> {
    const [row] = await s.truth<[{ actor: number; grant: number }]>`
      SELECT (SELECT count(*)::int FROM project_role_actors
                WHERE tenant_id = ${world.tenantId} AND project_id = ${projectId}
                  AND actor_type = 'user' AND actor_id = ${userId}) AS actor,
             (SELECT count(*)::int FROM permission_grants
                WHERE tenant_id = ${world.tenantId} AND permission = ${permission}
                  AND grantee_type = 'user' AND grantee_id = ${userId}) AS grant`;
    return row;
  }

  it('re-invited user: leftover Administrators actor and user grant from before the removal are cleaned by the tenant_member.invited cleanup — after activation project.admin is false and no user rows remain', async () => {
    // Arrange — U aktif, P'de Administrators + kullanıcı grant'i; çıkarılır, removed cleanup'ı ÇALIŞMAZ (DLQ)
    const world = await newWorld();
    const userId = await inviteUser(stack, world, 'u');
    await activate(stack, world, userId);
    const projectId = uuidv7();
    await assignRole(stack, world, projectId, world.roleIds.admin, userId);
    await grantToUser(stack, world, 'board.manage', userId);
    await remove(stack, world, userId);

    // Act — yeniden davet → invited cleanup (worker) → aktivasyon
    await reinvite(stack, world, 'u');
    await runCleanupForLatest(stack, world.tenantId, INVITED, userId);
    await activate(stack, world, userId);

    // Assert
    expect({
      projectAdmin: await canAdmin(stack, world, userId, projectId),
      rows: await referenceRows(stack, world.tenantId, { type: 'user', id: userId }),
    }).toEqual({ projectAdmin: false, rows: { members: 1, actors: 0, grants: 0 } });
  });

  it('assignment made after the re-invite survives a late replay of the original tenant_member.removed cleanup (actor + user grant kept)', async () => {
    // Arrange — U çıkarılır (cleanup DLQ'da), yeniden davet edilir, YENİ atama alır
    const world = await newWorld();
    const userId = await inviteUser(stack, world, 'u');
    await activate(stack, world, userId);
    await remove(stack, world, userId);
    const [removedEvent] = await outboxEvents(stack, world.tenantId, REMOVED, userId);
    await reinvite(stack, world, 'u');
    await activate(stack, world, userId);
    const newProject = uuidv7();
    await assignRole(stack, world, newProject, world.roleIds.developer, userId);
    await grantToUser(stack, world, 'issue.delete', userId);

    // Act — DLQ'daki eski removed event'i GEÇ oynatılır
    await runCleanup(stack, removedEvent!);

    // Assert
    expect(await rowsOf(stack, world, userId, newProject, 'issue.delete')).toEqual({
      actor: 1,
      grant: 1,
    });
  });

  describe.each([
    ['2000-01-01T00:00:00.000Z', 'app clock far behind the DB'],
    ['2100-01-01T00:00:00.000Z', 'app clock far ahead of the DB'],
  ])('S2 time source: FixedClock %s (%s)', (now) => {
    let skewed: CrossModuleStack;
    beforeAll(() => {
      skewed = createCrossModuleStack({ now, name: `reinvite-${now.slice(0, 4)}` });
    });
    afterAll(async () => {
      await skewed.close();
    });

    it('re-invite end to end gives the same result: pre-removal admin actor + grant gone, post-invite actor + grant kept through invited cleanup and a late removed replay; project.admin false on the old project, true on the new', async () => {
      // Arrange — eski atamalar (P_old Administrators + project.admin grant'i), çıkarma (cleanup yok)
      const world = await newWorld(skewed);
      const userId = await inviteUser(skewed, world, 'u');
      await activate(skewed, world, userId);
      const oldProject = uuidv7();
      await assignRole(skewed, world, oldProject, world.roleIds.admin, userId);
      await grantToUser(skewed, world, 'project.admin', userId);
      await remove(skewed, world, userId);
      const [removedEvent] = await outboxEvents(skewed, world.tenantId, REMOVED, userId);

      // Act — yeniden davet → invited cleanup → aktivasyon → yeni atamalar → eski removed geç oynatılır
      await reinvite(skewed, world, 'u');
      await runCleanupForLatest(skewed, world.tenantId, INVITED, userId);
      await activate(skewed, world, userId);
      const newProject = uuidv7();
      await assignRole(skewed, world, newProject, world.roleIds.admin, userId);
      await grantToUser(skewed, world, 'issue.delete', userId);
      await runCleanup(skewed, removedEvent!);

      // Assert
      expect({
        oldRows: await rowsOf(skewed, world, userId, oldProject, 'project.admin'),
        newRows: await rowsOf(skewed, world, userId, newProject, 'issue.delete'),
        adminOld: await canAdmin(skewed, world, userId, oldProject),
        adminNew: await canAdmin(skewed, world, userId, newProject),
      }).toEqual({
        oldRows: { actor: 0, grant: 0 },
        newRows: { actor: 1, grant: 1 },
        adminOld: false,
        adminNew: true,
      });
    });
  });

  it('a transaction that began before the re-invite commit but writes the actor after it keeps its row through the invited cleanup and a late removed replay', async () => {
    // Arrange — U bir kez üyeydi, çıkarıldı (removed cleanup DLQ'da)
    const world = await newWorld();
    const userId = await inviteUser(stack, world, 'u');
    await activate(stack, world, userId);
    await remove(stack, world, userId);
    const [removedEvent] = await outboxEvents(stack, world.tenantId, REMOVED, userId);
    const projectId = uuidv7();
    await stack.db.tenant(world.tenantId, (tx) =>
      stack.authz.projectAuthz.assignScheme(world.authzCtx(tx), projectId, {
        schemeId: world.defaultSchemeId,
      }),
    );
    const begun = deferred();
    const invited = deferred();

    // Act — tx A başlar (now() sabitlenir) → B yeniden davet eder ve commit eder → A U'yu aktör yapar ve commit eder
    const txA = stack.peer.tenant(world.tenantId, async (tx) => {
      await drizzleTx(tx).execute('select now()');
      begun.resolve();
      await invited.promise;
      return stack.authz.projectAuthz.setRoleActors(
        world.authzCtx(tx),
        projectId,
        world.roleIds.developer,
        { actors: [{ type: 'user', id: userId }] },
      );
    });
    await begun.promise;
    try {
      await reinvite(stack, world, 'u');
    } finally {
      invited.resolve();
    }
    await txA;
    await runCleanupForLatest(stack, world.tenantId, INVITED, userId);
    await runCleanup(stack, removedEvent!);

    // Assert
    expect(await rowsOf(stack, world, userId, projectId, '-')).toEqual({ actor: 1, grant: 0 });
  });

  /** copyFrom 422'sinin özeti: tür, alan yolları, mesajda beklenen belirteç geçiyor mu. */
  function copyRejection(outcome: Outcome<unknown>, token: string) {
    const reason = outcome.status === 'rejected' ? outcome.reason : null;
    const issues = reason instanceof ValidationError ? reason.issues : [];
    return {
      kind: outcomeKind(outcome),
      paths: issues.map((issue) => issue.path),
      listed: issues.some((issue) => issue.message.toLowerCase().includes(token)),
    };
  }

  it("BL-200: copyFrom of a scheme holding the re-invited user's grant from the previous membership is refused (422 on copyFromSchemeId, no scheme written); after the invited cleanup and a late removed replay no scheme holds a user grant for U", async () => {
    // Arrange — U'ya varsayılan şemada user grant; çıkarılır (removed cleanup ÇALIŞMAZ), yeniden davet edilir
    const world = await newWorld();
    const userId = await inviteUser(stack, world, 'u');
    await activate(stack, world, userId);
    await grantToUser(stack, world, 'board.manage', userId);
    await remove(stack, world, userId);
    const [removedEvent] = await outboxEvents(stack, world.tenantId, REMOVED, userId);
    await reinvite(stack, world, 'u');

    // Act — temizlik beklerken kopya; sonra invited cleanup + eski removed geç oynatılır
    const copy = await track(
      stack.db.tenant(world.tenantId, (tx) =>
        stack.authz.schemes.create(world.authzCtx(tx), {
          name: 'A copy',
          copyFromSchemeId: world.defaultSchemeId,
        }),
      ),
    ).done;
    await runCleanupForLatest(stack, world.tenantId, INVITED, userId);
    await runCleanup(stack, removedEvent!);

    // Assert
    const [copies] = await stack.truth<[{ n: number }]>`
      SELECT count(*)::int AS n FROM permission_schemes
       WHERE tenant_id = ${world.tenantId} AND name = 'A copy'`;
    expect({
      copy: copyRejection(copy, `user:${userId} (önceki üyelik)`),
      copies: copies.n,
      userGrants: (await referenceRows(stack, world.tenantId, { type: 'user', id: userId })).grants,
    }).toEqual({
      copy: { kind: '422', paths: ['copyFromSchemeId'], listed: true },
      copies: 0,
      userGrants: 0,
    });
  });

  it('BL-201: a member_removed cleanup paused after reading "no membership" keeps the actor and user grant written by a re-invite that commits in that window, and still deletes the pre-removal leftovers', async () => {
    // Arrange — U'nun eski atamaları (kalıntı), çıkarma; removed event DLQ'da
    const world = await newWorld();
    const userId = await inviteUser(stack, world, 'u');
    await activate(stack, world, userId);
    const oldProject = uuidv7();
    await assignRole(stack, world, oldProject, world.roleIds.admin, userId);
    await grantToUser(stack, world, 'board.manage', userId);
    await remove(stack, world, userId);
    const [removedEvent] = await outboxEvents(stack, world.tenantId, REMOVED, userId);
    const newProject = uuidv7();

    // Act — cleanup getMembership'ten (null) sonra kapıda durur; ayrı havuzda davet + grant + aktör commit; kapı açılır
    const gate = stack.cleanupGate.arm(['getMembership'], userId);
    const cleanup = track(runCleanup(stack, removedEvent!));
    const gatedOn = await Promise.race([
      gate.reached,
      cleanup.done.then((o) => `cleanup bitti, kapıya gelmedi: ${outcomeKind(o)}`),
    ]);
    const windowSteps: Array<(tx: TenantTx) => Promise<unknown>> = [
      (tx) =>
        stack.identity.members.invite(world.idCtx(tx), { email: world.email('u'), name: 'u' }),
      (tx) =>
        stack.authz.grants.add(world.authzCtx(tx), world.defaultSchemeId, {
          permission: 'issue.delete',
          granteeType: 'user',
          granteeId: userId,
        }),
      async (tx) => {
        await stack.authz.projectAuthz.assignScheme(world.authzCtx(tx), newProject, {
          schemeId: world.defaultSchemeId,
        });
        await stack.authz.projectAuthz.setRoleActors(
          world.authzCtx(tx),
          newProject,
          world.roleIds.developer,
          { actors: [{ type: 'user', id: userId }] },
        );
      },
    ];
    const windowStates: Array<'settled' | 'blocked'> = [];
    const windowRuns: Array<Promise<Outcome<unknown>>> = [];
    try {
      for (const step of windowSteps) {
        const pid = deferred<number>();
        const run = track(
          stack.peer.tenant(world.tenantId, async (tx) => {
            pid.resolve(await backendPid(tx));
            return step(tx);
          }),
        );
        windowRuns.push(run.done);
        const state = await untilSettledOrBlocked(stack, run, pid.promise);
        windowStates.push(state);
        if (state === 'blocked') break;
      }
    } finally {
      gate.release();
    }
    const windowOutcomes = (await Promise.all(windowRuns)).map(outcomeKind);
    const cleanupOutcome = outcomeKind(await cleanup.done);

    // Assert
    expect({
      gatedOn,
      windowStates,
      windowOutcomes,
      cleanupOutcome,
      oldRows: await rowsOf(stack, world, userId, oldProject, 'board.manage'),
      newRows: await rowsOf(stack, world, userId, newProject, 'issue.delete'),
    }).toEqual({
      gatedOn: 'getMembership',
      windowStates: ['settled', 'settled', 'settled'],
      windowOutcomes: ['fulfilled', 'fulfilled', 'fulfilled'],
      cleanupOutcome: 'fulfilled',
      oldRows: { actor: 0, grant: 0 },
      newRows: { actor: 1, grant: 1 },
    });
  });
});
