import { AuthzChangedPayloadSchema } from '@orbit/contracts';
import { describe, expect, it } from 'vitest';

import { cacheKeys } from '../../../src/index.js';
import { effectiveRulesFor } from '../../../src/testing/index.js';
import { createHarness } from '../helpers.js';

/**
 * A3 · BL-187 (security HIGH, A01): uuid harf varyantı ayrı cache anahtarına düşüyordu → invalidator küçük harfli
 * anahtarı yeniler, BÜYÜK harfli girdi bayat kalır (yetki kaldırıldıktan sonra L2'den `true`) + BL-93 yüzeyi
 * (atamalı proje × 2^harf varyantı kadar gen/eff anahtarı).
 *
 * Sözleşme: `cacheKeys` her id'yi (tenant, user, project) `toLowerCase()` ile kanonikleştirir; loader `load` /
 * `loadBrowsable` girişinde userId/projectId küçük harfe çevrilir (L1 anahtarı dahil); `resolveProjectId` uuid'yi
 * küçük harf döner; project-authz komutlarının `ProjectId` şeması küçük harfe dönüştürür (event projectId'si küçük).
 */
const T = '0199abcd-ef01-7abc-8def-0123456789ab';
const U = '0199fedc-ba98-7fed-bcba-fedcba987654';
const P = '0199aaaa-bbbb-7ccc-addd-eeeeffffaaaa';
const mixed = (id: string): string =>
  [...id].map((ch, i) => (i % 2 === 0 ? ch.toUpperCase() : ch)).join('');

describe('cacheKeys: ids are canonical lower case (BL-187)', () => {
  const keys = cacheKeys('test:authz');

  it.each([
    ['upper case', (id: string) => id.toUpperCase()],
    ['mixed case', mixed],
  ])('%s tenant/user/project ids produce the lower-case keys', (_, variant) => {
    // Arrange
    const [t, u, p] = [variant(T), variant(U), variant(P)];

    // Act
    const produced = [
      keys.genTenant(t),
      keys.genUser(t, u),
      keys.genProject(t, p),
      keys.genBrowse(t),
      keys.effective(t, u, p),
      keys.browse(t, u),
    ];

    // Assert
    expect(produced).toEqual([
      `test:authz:gen:t:${T}`,
      `test:authz:gen:u:${T}:${U}`,
      `test:authz:gen:p:${T}:${P}`,
      `test:authz:gen:b:${T}`,
      `test:authz:eff:${T}:${U}:${P}`,
      `test:authz:browse:${T}:${U}`,
    ]);
  });
});

describe('effective-loader: case variants of one uuid share one cache entry (BL-187)', () => {
  const keys = cacheKeys('test:authz');

  it('an UPPER-case then a lower-case load of the same project writes gen:p and eff under one lower-case key and the second load is an L1 hit', async () => {
    // Arrange
    const h = createHarness();
    const bob = h.world.users.bob;
    const p2 = h.world.projects.P2.id;
    const read = h.readCtx();

    // Act
    const upper = await h.authz.loader.load(read.ctx, bob.toUpperCase(), p2.toUpperCase());
    const lower = await h.authz.loader.load(read.ctx, bob, p2);

    // Assert
    const genPKeys = new Set(
      h.cacheCalls
        .filter((c) => c.op === 'setIfAbsent' && c.key.includes(':gen:p:'))
        .map((c) => c.key),
    );
    const effKeys = new Set(h.cacheCalls.filter((c) => c.op === 'set').map((c) => c.key));
    expect({ genP: [...genPKeys], eff: [...effKeys] }).toEqual({
      genP: [keys.genProject(h.world.tenantId, p2)],
      eff: [keys.effective(h.world.tenantId, bob, p2)],
    });
    expect(h.authz.loader.stats).toMatchObject({ l1Hits: 1, misses: 1 });
    expect(lower).toEqual(upper);
    expect(lower).toEqual(effectiveRulesFor(h.world, 'bob', 'P2'));
  });

  it('loadBrowsable with an UPPER-case user id and then the lower-case id: one L2 browse key, the second call is an L1 hit', async () => {
    // Arrange
    const h = createHarness();
    const ivan = h.world.users.ivan;
    const read = h.readCtx();

    // Act
    const upper = await h.authz.loader.loadBrowsable(read.ctx, ivan.toUpperCase());
    const lower = await h.authz.loader.loadBrowsable(read.ctx, ivan);

    // Assert
    const browseKeys = new Set(h.cacheCalls.filter((c) => c.op === 'set').map((c) => c.key));
    expect([...browseKeys]).toEqual([keys.browse(h.world.tenantId, ivan)]);
    expect(h.authz.loader.stats).toMatchObject({ l1Hits: 1, misses: 1 });
    expect(upper).toEqual({ all: false, projectIds: [h.world.projects.P2.id] });
    expect(lower).toEqual(upper);
  });
});

describe('project-authz: project ids are canonicalized to lower case (BL-187)', () => {
  it('resolveProjectId returns an UPPER-case uuid in lower case without opening a tx', async () => {
    // Arrange
    const h = createHarness();
    const read = h.readCtx();
    const p3 = h.world.projects.P3.id;

    // Act
    const resolved = await h.authz.projectAuthz.resolveProjectId(read.ctx, p3.toUpperCase());

    // Assert
    expect(resolved).toBe(p3);
    expect(read.tx.opened).toBe(0);
  });

  it('setRoleActors with an UPPER-case project id diffs against the stored actors and publishes the lower-case project id', async () => {
    // Arrange: P1 DEV aktörleri = bob, grace → yalnızca bob kalsın
    const h = createHarness();
    const p1 = h.world.projects.P1.id;
    const { bob, grace } = h.world.users;

    // Act
    const result = await h.authz.projectAuthz.setRoleActors(
      h.cmd(h.actor('alice')),
      p1.toUpperCase(),
      h.world.roles.DEV.id,
      { actors: [{ type: 'user', id: bob }] },
    );

    // Assert
    expect(result).toEqual({ added: [], removed: [{ type: 'user', id: grace }] });
    const [event] = h.outbox.events;
    const payload = AuthzChangedPayloadSchema.parse(event?.payload);
    expect({
      aggregateId: event?.aggregateId,
      projectId: payload.change.kind === 'role_actors.replaced' ? payload.change.projectId : null,
      projectIds: payload.invalidate.projectIds,
    }).toEqual({ aggregateId: p1, projectId: p1, projectIds: [p1] });
  });
});
