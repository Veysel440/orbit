import { uuidv7 } from '@orbit/core';
import type { Permission } from '@orbit/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// K-20 tembel okuma bağlamı (A3 sözleşmesi) — uygulanana kadar çağrı TypeError verir
import { authzReadCtx } from '../../src/application/context.js';
import type { World } from '../../src/testing/index.js';
import { createHarness, type Harness } from './harness.js';

/**
 * A3 · BL-110 (gerçek Postgres + Redis): `permission_grants.permission` sütununda CHECK/enum YOK (0003: "katalog
 * genişleyebilir, uygulama zod ile doğrular") → katalog dışı izinli satır uygulama rolüyle (RLS içinde, repository
 * yolundan) yazılabiliyor. Loader bu kuralı entry'den düşürmeli (çökmeden, WARN ile) ve temizlenmiş entry
 * Redis'te ayrıştırılabilir kalmalı (kalıcı miss yok).
 */
let h: Harness;
let world: World;
const unknownPermission = 'x.y' as Permission;

beforeAll(async () => {
  h = await createHarness();
  world = await h.seedWorld();
  // Empty scheme (P3'e atanmış, grant'siz) → tek kural katalog dışı `x.y` (anyone_logged_in)
  await h.db.tenant(world.tenantId, (tx) =>
    h.repo.grants.insert(
      { tx, tenantId: world.tenantId },
      {
        id: uuidv7(),
        schemeId: world.schemes.Empty.id,
        permission: unknownPermission,
        granteeType: 'anyone_logged_in',
        granteeId: null,
        condition: [],
        createdAt: h.clock.now(),
        createdBy: null,
      },
    ),
  );
});

afterAll(async () => {
  await h.deleteTenant(world.tenantId);
  await h.close();
});

describe('out-of-catalog permission rows (BL-110)', () => {
  it('the DB accepts a permission outside the catalog through the app role (no CHECK/enum on permission_grants.permission)', async () => {
    // Act
    const [row] = await h.truth<[{ count: number }]>`
      SELECT count(*)::int AS count FROM permission_grants
      WHERE tenant_id = ${world.tenantId} AND permission = ${unknownPermission}`;

    // Assert
    expect(row.count).toBe(1);
  });

  it('a rule with that permission is dropped from the entry with a WARN; loading does not crash', async () => {
    // Arrange: taze L1 (aynı Redis/repo/log); bob DEV@P3
    const authz = h.withSettings({});
    const warningsBefore = h.log.warnings.length;

    // Act
    const entry = await h.db.tenant(world.tenantId, (tx) =>
      authz.loader.load({ tx, tenantId: world.tenantId }, world.users.bob, world.projects.P3.id),
    );

    // Assert
    expect(entry.rules).toEqual([]);
    expect(h.log.warnings.length - warningsBefore).toBe(1);
  });

  it('the cleaned entry is stored parseable in Redis: after L1 is cleared the next read is an L2 hit without a tx', async () => {
    // Arrange: carol (aktif üye) — bob testinden bağımsız anahtar
    const authz = h.withSettings({});
    const tx = { opened: 0 };
    const readCtx = () =>
      authzReadCtx(world.tenantId, (fn) => {
        tx.opened += 1;
        return h.db.tenant(world.tenantId, fn);
      });
    await authz.loader.load(readCtx(), world.users.carol, world.projects.P3.id);
    authz.loader.clearL1();

    // Act
    const entry = await authz.loader.load(readCtx(), world.users.carol, world.projects.P3.id);

    // Assert
    expect(entry.rules).toEqual([]);
    expect(authz.loader.stats).toMatchObject({ l2Hits: 1, parseErrors: 0 });
    expect(tx.opened).toBe(1);
  });
});
