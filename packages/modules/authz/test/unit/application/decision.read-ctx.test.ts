import { ForbiddenError, NotFoundError } from '@orbit/core';
import { describe, expect, expectTypeOf, it } from 'vitest';

import type { AuthzLoadCtx, DecisionApi, UsersWithPermissionApi } from '../../../src/index.js';
import { createHarness } from '../helpers.js';

/**
 * A3 · BL-188 (arch MAJOR-1 + db Orta): karar yüzeyi tembel okuma bağlamını kabul eder — `can`, `canAny`,
 * `explain`, `assert`, `isTenantAdmin`, `assertTenantAdmin`, `filterUsersWithPermission` → `ctx: AuthzLoadCtx`.
 *  - `can(readCtx)`: L1/L2 hit'te `withTx` 0; miss'te L2 `withTx` çözüldükten sonra (post-commit) dolar.
 *  - `isTenantAdmin(readCtx)`: identity port'unu TAZE okur (cache yok) → her çağrı tek kısa `withTx`.
 *  - `assert(readCtx)` red yolu: 404/403 politikası AuthzCtx ile aynı.
 *  - `filterUsersWithPermission(readCtx)`: ikinci koşu (L1 temiz) N kullanıcı için N L2 hit, tx yok.
 * Yalnızca sayı/davranış; süre assert'i yok.
 */

describe('DecisionApi accepts AuthzLoadCtx (type lock, BL-188)', () => {
  it('every decision method and filterUsersWithPermission take AuthzLoadCtx as their context', () => {
    expectTypeOf<Parameters<DecisionApi['can']>[0]>().toEqualTypeOf<AuthzLoadCtx>();
    expectTypeOf<Parameters<DecisionApi['canAny']>[0]>().toEqualTypeOf<AuthzLoadCtx>();
    expectTypeOf<Parameters<DecisionApi['explain']>[0]>().toEqualTypeOf<AuthzLoadCtx>();
    expectTypeOf<Parameters<DecisionApi['assert']>[0]>().toEqualTypeOf<AuthzLoadCtx>();
    expectTypeOf<Parameters<DecisionApi['isTenantAdmin']>[0]>().toEqualTypeOf<AuthzLoadCtx>();
    expectTypeOf<Parameters<DecisionApi['assertTenantAdmin']>[0]>().toEqualTypeOf<AuthzLoadCtx>();
    expectTypeOf<
      Parameters<UsersWithPermissionApi['filterUsersWithPermission']>[0]
    >().toEqualTypeOf<AuthzLoadCtx>();
  });
});

describe('can / canAny / explain on a read ctx (BL-188)', () => {
  it('can on a read ctx: a miss opens one tx and fills L2 after it closed; an L1 hit and an L2 hit open none', async () => {
    // Arrange
    const h = createHarness();
    const ivan = h.actor('ivan');
    const scope = { projectId: h.world.projects.P2.id };
    const miss = h.readCtx();
    const l1 = h.readCtx();
    const l2 = h.readCtx();

    // Act
    const onMiss = await h.authz.can(miss.ctx, ivan, 'issue.create', scope);
    const missEvents = h.events.slice();
    const onL1 = await h.authz.can(l1.ctx, ivan, 'issue.create', scope);
    h.authz.loader.clearL1();
    const onL2 = await h.authz.can(l2.ctx, ivan, 'issue.create', scope);

    // Assert
    expect([onMiss, onL1, onL2]).toEqual([true, true, true]);
    expect([miss.tx.opened, l1.tx.opened, l2.tx.opened]).toEqual([1, 0, 0]);
    expect(missEvents).toEqual([
      'cache:readWithGens',
      'tx:open',
      'tx:close',
      'cache:setIfAbsent',
      'cache:setIfAbsent',
      'cache:setIfAbsent',
      'cache:set',
    ]);
  });

  it('canAny and explain on a read ctx answer like on the caller-owned AuthzCtx', async () => {
    // Arrange: ivan DEV@P2 (Locked) → issue.create evet, project.admin/board.manage hayır
    const h = createHarness();
    const ivan = h.actor('ivan');
    const scope = { projectId: h.world.projects.P2.id };
    const reference = {
      any: await h.authz.canAny(h.ctx(), ivan, ['project.admin', 'board.manage'], scope),
      explain: await h.authz.explain(h.ctx(), ivan, 'project.admin', scope),
    };
    h.authz.loader.clearL1();
    const read = h.readCtx();

    // Act
    const answer = {
      any: await h.authz.canAny(read.ctx, ivan, ['project.admin', 'board.manage'], scope),
      explain: await h.authz.explain(read.ctx, ivan, 'project.admin', scope),
    };

    // Assert
    expect(answer).toEqual(reference);
    expect(answer.any).toBe(false);
    expect(read.tx.opened).toBe(1);
  });
});

describe('assert on a read ctx keeps the 404/403 policy (BL-188)', () => {
  it('an actor who cannot see the project gets NotFoundError', async () => {
    // Arrange: carol P2'yi göremez (Locked; DEV/lead değil)
    const h = createHarness();

    // Act
    const run = h.authz.assert(h.readCtx().ctx, h.actor('carol'), 'issue.create', {
      projectId: h.world.projects.P2.id,
    });

    // Assert
    await expect(run).rejects.toBeInstanceOf(NotFoundError);
  });

  it('an actor who sees the project but lacks the permission gets ForbiddenError with permission and projectId', async () => {
    // Arrange: ivan DEV@P2 → browse evet, project.admin hayır
    const h = createHarness();
    const projectId = h.world.projects.P2.id;

    // Act
    const run = h.authz.assert(h.readCtx().ctx, h.actor('ivan'), 'project.admin', { projectId });

    // Assert
    await expect(run).rejects.toBeInstanceOf(ForbiddenError);
    await expect(run).rejects.toMatchObject({
      details: { permission: 'project.admin', projectId, reason: 'no_grant' },
    });
  });
});

describe('isTenantAdmin / assertTenantAdmin on a read ctx (BL-188)', () => {
  it('isTenantAdmin reads identity fresh in one short tx per call (no cache): a demotion is seen by the next call', async () => {
    // Arrange
    const h = createHarness();
    const alice = h.actor('alice');
    const read = h.readCtx();
    const first = await h.authz.isTenantAdmin(read.ctx, alice);
    h.identityState.members.set(`${h.world.tenantId}:${alice.userId}`, {
      status: 'active',
      isTenantAdmin: false,
    });

    // Act
    const second = await h.authz.isTenantAdmin(read.ctx, alice);

    // Assert
    expect([first, second]).toEqual([true, false]);
    expect(read.tx).toEqual({ opened: 2, closed: 2 });
  });

  it('assertTenantAdmin on a read ctx rejects a non-admin with ForbiddenError TENANT_ADMIN_REQUIRED', async () => {
    // Arrange
    const h = createHarness();

    // Act
    const run = h.authz.assertTenantAdmin(h.readCtx().ctx, h.actor('bob'));

    // Assert
    await expect(run).rejects.toBeInstanceOf(ForbiddenError);
    await expect(run).rejects.toMatchObject({ details: { reason: 'TENANT_ADMIN_REQUIRED' } });
  });

  it('assertTenantAdmin on a read ctx lets a tenant admin through', async () => {
    // Arrange
    const h = createHarness();
    const read = h.readCtx();

    // Act
    const run = h.authz.assertTenantAdmin(read.ctx, h.actor('alice'));

    // Assert
    await expect(run).resolves.toBeUndefined();
    expect(read.tx.opened).toBe(1);
  });
});

describe('filterUsersWithPermission on a read ctx (BL-188)', () => {
  it('the second run with L1 cleared is served entirely from L2: N l2 hits, no tx, same answer', async () => {
    // Arrange: 10 dünya kullanıcısı × P2 project.browse
    const h = createHarness();
    const userIds = Object.values(h.world.users);
    const scope = { projectId: h.world.projects.P2.id };
    const first = await h.authz.filterUsersWithPermission(
      h.readCtx().ctx,
      userIds,
      'project.browse',
      scope,
    );
    h.authz.loader.clearL1();
    const hitsBefore = h.authz.loader.stats.l2Hits;
    const read = h.readCtx();

    // Act
    const second = await h.authz.filterUsersWithPermission(
      read.ctx,
      userIds,
      'project.browse',
      scope,
    );

    // Assert
    expect(h.authz.loader.stats.l2Hits - hitsBefore).toBe(userIds.length);
    expect(read.tx.opened).toBe(0);
    expect(second).toEqual(first);
    expect(second).toEqual(
      [h.world.users.alice, h.world.users.bob, h.world.users.ivan].filter((id) =>
        userIds.includes(id),
      ),
    );
  });
});

describe('assert: the 403 details carry the canonical projectId (A6a review, BG-39)', () => {
  it('a denial for an UPPER-case projectId reports the lower-case id (another module may call with any case)', async () => {
    // Arrange: ivan DEV@P2 → browse evet, project.admin hayır
    const h = createHarness();
    const projectId = h.world.projects.P2.id;

    // Act
    const run = h.authz.assert(h.readCtx().ctx, h.actor('ivan'), 'project.admin', {
      projectId: projectId.toUpperCase(),
    });

    // Assert
    await expect(run).rejects.toMatchObject({
      details: { permission: 'project.admin', projectId, reason: 'no_grant' },
    });
  });
});
