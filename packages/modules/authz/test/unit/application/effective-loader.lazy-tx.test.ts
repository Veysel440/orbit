import { describe, expect, it } from 'vitest';

import { cacheKeys } from '../../../src/index.js';
import { effectiveRulesFor } from '../../../src/testing/index.js';
import { createHarness } from '../helpers.js';

/**
 * A3 · K-20 (BL-124 + BL-144) · K-19 (BL-93): tembel tenant bağlamı.
 *
 * Sözleşme: `AuthzReadCtx { tenantId; withTx(fn) }` ile loader L1/L2 hit'te tx AÇMAZ; miss'te `readWithGens`
 * tx'ten ÖNCE, tam 1 `withTx`, gen üretimi (`setIfAbsent`) ve L2 yazımı (`set`) `withTx` promise'i çözüldükten
 * SONRA (post-commit). Çağıranın açtığı tx ile gelen `AuthzCtx` (komutlardaki assert) L2'ye hiç yazmaz.
 * Bilinmeyen proje (port → null) → gen/L2 yazılmaz, karar semantiği K8 ile aynı.
 */
const keys = cacheKeys('test:authz');

describe('effective-loader: lazy tenant tx (K-20)', () => {
  it('an L1 hit on a read ctx opens no tx and makes no cache call', async () => {
    // Arrange
    const h = createHarness();
    const bob = h.world.users.bob;
    const p2 = h.world.projects.P2.id;
    const read = h.readCtx();
    await h.authz.loader.load(read.ctx, bob, p2);
    const callsBefore = h.cacheCalls.length;

    // Act
    const again = await h.authz.loader.load(read.ctx, bob, p2);

    // Assert
    expect(read.tx.opened).toBe(1);
    expect(h.cacheCalls).toHaveLength(callsBefore);
    expect(again).toEqual(effectiveRulesFor(h.world, 'bob', 'P2'));
  });

  it('an L2 hit with all gens present and matching opens no tx and writes nothing', async () => {
    // Arrange
    const h = createHarness();
    const bob = h.world.users.bob;
    const p2 = h.world.projects.P2.id;
    await h.authz.loader.load(h.readCtx().ctx, bob, p2);
    h.authz.loader.clearL1();
    const writesBefore = { setIfAbsent: h.countCalls('setIfAbsent'), set: h.countCalls('set') };
    const read = h.readCtx();

    // Act
    const result = await h.authz.loader.load(read.ctx, bob, p2);

    // Assert
    expect(read.tx.opened).toBe(0);
    expect({ setIfAbsent: h.countCalls('setIfAbsent'), set: h.countCalls('set') }).toEqual(
      writesBefore,
    );
    expect(h.authz.loader.stats.l2Hits).toBe(1);
    expect(result).toEqual(effectiveRulesFor(h.world, 'bob', 'P2'));
  });

  it('a miss on a read ctx reads L2 before the tx, opens exactly one tx and creates gens / writes L2 only after it resolved', async () => {
    // Arrange
    const h = createHarness();
    const read = h.readCtx();

    // Act
    await h.authz.loader.load(read.ctx, h.world.users.bob, h.world.projects.P2.id);

    // Assert
    expect(read.tx).toEqual({ opened: 1, closed: 1 });
    expect(h.events).toEqual([
      'cache:readWithGens',
      'tx:open',
      'tx:close',
      'cache:setIfAbsent',
      'cache:setIfAbsent',
      'cache:setIfAbsent',
      'cache:set',
    ]);
  });

  it('a miss on a caller-owned AuthzCtx never creates gens nor writes L2 (reading L2 is allowed); the entry still lands in L1', async () => {
    // Arrange
    const h = createHarness();
    const bob = h.world.users.bob;
    const p2 = h.world.projects.P2.id;

    // Act
    const first = await h.authz.loader.load(h.ctx(), bob, p2);
    const second = await h.authz.loader.load(h.ctx(), bob, p2);

    // Assert
    expect({ setIfAbsent: h.countCalls('setIfAbsent'), set: h.countCalls('set') }).toEqual({
      setIfAbsent: 0,
      set: 0,
    });
    expect(h.authz.loader.stats.l1Hits).toBe(1);
    expect(second).toEqual(first);
    expect(first).toEqual(effectiveRulesFor(h.world, 'bob', 'P2'));
  });

  it('missing gens are created with SET NX and a 86 400 s TTL; a gen that appeared meanwhile blocks the L2 write and the next read recomputes the right entry', async () => {
    // Arrange
    const h = createHarness();
    const bob = h.world.users.bob;
    const p2 = h.world.projects.P2.id;
    const genP = keys.genProject(h.world.tenantId, p2);
    h.hooks.intercept = async (call) => {
      // okuma (gen yok) ile üretim arasında başka bir yazar (invalidator) gen'i koydu
      if (call.op === 'setIfAbsent' && call.key === genP) {
        await h.cache.set(genP, 'bumped-elsewhere', 86_400);
      }
    };

    // Act
    await h.authz.loader.load(h.readCtx().ctx, bob, p2);
    const firstRound = h.cacheCalls.slice();
    h.hooks.intercept = undefined;
    h.authz.loader.clearL1();
    const rulesBefore = h.store.calls.loadRules;
    const recomputed = await h.authz.loader.load(h.readCtx().ctx, bob, p2);

    // Assert
    expect(firstRound.filter((c) => c.op === 'setIfAbsent').map((c) => [c.key, c.ttlSec])).toEqual([
      [keys.genTenant(h.world.tenantId), 86_400],
      [keys.genUser(h.world.tenantId, bob), 86_400],
      [genP, 86_400],
    ]);
    expect(firstRound.filter((c) => c.op === 'set')).toHaveLength(0);
    expect(h.store.calls.loadRules).toBe(rulesBefore + 1);
    expect(recomputed).toEqual(effectiveRulesFor(h.world, 'bob', 'P2'));
  });
});

describe('effective-loader: unknown project (K-19 · BL-93)', () => {
  it('a project the port does not know writes neither gens nor L2 even on a read ctx, and is served from L1 afterwards', async () => {
    // Arrange
    const h = createHarness();
    const read = h.readCtx();
    const bob = h.world.users.bob;
    const p9 = h.world.projects.P9.id; // inPort: false → ProjectsReadPort.findById → null

    // Act
    await h.authz.loader.load(read.ctx, bob, p9);
    await h.authz.loader.load(read.ctx, bob, p9);

    // Assert
    expect({ setIfAbsent: h.countCalls('setIfAbsent'), set: h.countCalls('set') }).toEqual({
      setIfAbsent: 0,
      set: 0,
    });
    expect(read.tx.opened).toBe(1);
    expect(h.authz.loader.stats.l1Hits).toBe(1);
    expect(h.cache.keys()).toEqual([]);
  });

  it('decision semantics for an unknown project are unchanged (K8: tenant default scheme rules apply, no lead)', async () => {
    // Arrange: bob DEV@P9 (atama yok, port bilmiyor) → Default scheme'in Developers kuralları
    const h = createHarness();
    const p9 = h.world.projects.P9.id;
    h.world.roleActors.push({ project: 'P9', role: 'DEV', actor: { type: 'user', name: 'bob' } });
    h.store.actors.push({
      tenantId: h.world.tenantId,
      projectId: p9,
      roleId: h.world.roles.DEV.id,
      type: 'user',
      id: h.world.users.bob,
    });
    const viaCommandCtx = await h.authz.loader.load(h.ctx(), h.world.users.bob, p9);
    h.authz.loader.clearL1();

    // Act
    const viaReadCtx = await h.authz.loader.load(h.readCtx().ctx, h.world.users.bob, p9);

    // Assert
    expect(viaReadCtx).toEqual(effectiveRulesFor(h.world, 'bob', 'P9'));
    expect(viaReadCtx).toEqual(viaCommandCtx);
    expect(viaReadCtx.isLead).toBe(false);
    expect(viaReadCtx.schemeId).toBe(h.world.schemes.Default.id);
  });

  it('loadBrowsable on a read ctx fills L2 after the tx, independent of project knowledge', async () => {
    // Arrange
    const h = createHarness();
    const read = h.readCtx();

    // Act
    const result = await h.authz.loader.loadBrowsable(read.ctx, h.world.users.bob);

    // Assert
    expect(result).toEqual({
      all: false,
      projectIds: [h.world.projects.P1.id, h.world.projects.P2.id].sort(),
    });
    expect(h.events).toEqual([
      'cache:readWithGens',
      'tx:open',
      'tx:close',
      'cache:setIfAbsent',
      'cache:setIfAbsent',
      'cache:setIfAbsent',
      'cache:set',
    ]);
  });
});

describe('decision / project API accept a read ctx (AuthzLoadCtx)', () => {
  it('effectivePermissions on a read ctx equals the AuthzCtx answer and a repeated call opens no tx', async () => {
    // Arrange
    const h = createHarness();
    const bob = h.actor('bob');
    const p2 = h.world.projects.P2.id;
    // ayrı dünya: DTO id taşımaz ({ permission, kind }), çağıranın tx'iyle bugünkü yanıt referans
    const reference = createHarness();
    const referenceAnswer = await reference.authz.effectivePermissions(
      reference.ctx(),
      reference.actor('bob'),
      reference.world.projects.P2.id,
    );
    const read = h.readCtx();

    // Act
    const first = await h.authz.effectivePermissions(read.ctx, bob, p2);
    const second = await h.authz.effectivePermissions(read.ctx, bob, p2);

    // Assert
    expect(first).toEqual(referenceAnswer);
    expect(second).toEqual(first);
    expect(read.tx.opened).toBe(1);
  });

  it('browsableProjects on a read ctx: a repeated call is served without a tx', async () => {
    // Arrange
    const h = createHarness();
    const read = h.readCtx();

    // Act
    const first = await h.authz.browsableProjects(read.ctx, h.actor('ivan'));
    const second = await h.authz.browsableProjects(read.ctx, h.actor('ivan'));

    // Assert
    expect(first).toEqual({ all: false, projectIds: [h.world.projects.P2.id] });
    expect(second).toEqual(first);
    expect(read.tx.opened).toBe(1);
  });

  it('resolveProjectId on a read ctx: a uuid needs no tx, a key is resolved in exactly one tx', async () => {
    // Arrange
    const h = createHarness();
    const byId = h.readCtx();
    const byKey = h.readCtx();

    // Act
    const fromUuid = await h.authz.projectAuthz.resolveProjectId(byId.ctx, h.world.projects.P3.id);
    const fromKey = await h.authz.projectAuthz.resolveProjectId(byKey.ctx, 'P2');

    // Assert
    expect(fromUuid).toBe(h.world.projects.P3.id);
    expect(byId.tx.opened).toBe(0);
    expect(fromKey).toBe(h.world.projects.P2.id);
    expect(byKey.tx.opened).toBe(1);
  });
});
