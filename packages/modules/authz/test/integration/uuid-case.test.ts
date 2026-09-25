import type { Actor } from '@orbit/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { authzReadCtx, createRedisCacheStore, createStubProjectsPort } from '../../src/index.js';
import { createFakeIdentityPort, createTestAuthz, type World } from '../../src/testing/index.js';
import { createHarness, type Harness } from './harness.js';

/**
 * A3 · BL-187 (security HIGH, A01) — gerçek Postgres + gerçek Redis: uuid harf varyantı ayrı cache anahtarına
 * düşüyordu. Postgres uuid karşılaştırması harf duyarsız (stub projects port'u ve repository BÜYÜK harfli id'yi
 * atamalı proje olarak bulur), cache anahtarı ise harf duyarlı → BÜYÜK harfli anahtarla ısıtılmış L2 girdisi,
 * küçük harfli projectId ile yayınlanan `authz.changed` sonrasında yenilenmez → kaldırılan yetki L2'den `true`.
 *
 * Üretimdeki gibi `createStubProjectsPort()` (atamalı uuid = bilinen proje) kullanılır; harness'ın fake projects
 * port'u harf duyarlı Map olduğundan BÜYÜK harfli id'yi "bilinmeyen" sayar ve L2'ye yazmaz (senaryoyu gizler).
 */
let h: Harness;
let world: World;

beforeAll(async () => {
  h = await createHarness();
  world = await h.seedWorld();
});

afterAll(async () => {
  await h.deleteTenant(world.tenantId);
  await h.close();
});

describe('uuid case variants and cache invalidation (BL-187)', () => {
  it('after the admin group is removed with the lower-case project id, can(project.admin) with the UPPER-case id is false (not served stale from L2)', async () => {
    // Arrange: judy → p2-admins grubu → P2 ADM (Locked: project.admin ← ADM)
    const t = world.tenantId;
    const judy: Actor = { userId: world.users.judy, kind: 'user' };
    const p2 = world.projects.P2.id;
    const p2Upper = p2.toUpperCase();
    const { authz } = createTestAuthz({
      clock: h.clock,
      log: h.log,
      cache: createRedisCacheStore(h.redis),
      identity: createFakeIdentityPort(h.identity),
      projects: createStubProjectsPort(),
      repo: h.repo,
      options: { keyPrefix: h.keyPrefix, cacheWarnIntervalMs: 0 },
    });
    const readCtx = authzReadCtx(t, (fn) => h.db.tenant(t, fn));
    const canAdminUpper = () =>
      h.db.tenant(t, (tx) =>
        authz.can({ tx, tenantId: t }, judy, 'project.admin', { projectId: p2Upper }),
      );
    await authz.loader.load(readCtx, judy.userId, p2Upper); // L2'yi BÜYÜK harfli projectId ile ısıt
    authz.loader.clearL1();
    expect(await canAdminUpper()).toBe(true);

    // Act: admin grubu küçük harfli projectId ile kaldırılır → event → invalidator
    await h.db.tenant(t, (tx) =>
      h.authz.projectAuthz.setRoleActors(
        { tx, tenantId: t, actor: { userId: world.users.alice, kind: 'user' } },
        p2,
        world.roles.ADM.id,
        { actors: [] },
      ),
    );
    const event = (await h.outboxEvents(t)).at(-1)!;
    const [invalidator] = h.consumers;
    await h.db.tenant(t, (tx) =>
      invalidator!.handle(event, { tx, log: h.log, clock: h.clock, attempt: 1 }),
    );
    authz.loader.clearL1();
    const after = await canAdminUpper();

    // Assert
    expect(after).toBe(false);
  });
});
