import { uuidv7 } from '@orbit/core';
import { describe, expect, it } from 'vitest';

import { createStubProjectsPort } from '../../../src/infrastructure/stub-projects-port.js';
import {
  buildWorld,
  createInMemoryAuthzRepository,
  fakeTx,
  seedWorldStore,
  type AuthzRepository,
} from '../../../src/testing/index.js';

/**
 * A3 · K-19 (BL-93) — kullanıcı kararı "atamalıysa bilinir": M1 gelene kadar stub, projeyi yalnızca
 * `project_permission_schemes` satırı varsa (uuid VE `repo.assignments.get(authzCtx(tx), id)` null değil) bilir.
 * Rastgele uuid artık proje değildir → loader gen/L2 yazmaz (DoS vektörü kapanır). İç imza:
 * `createStubProjectsPort(repo: Pick<AuthzRepository, 'assignments'>)`; public `createStubProjectsPort()` değişmez.
 */
function setup() {
  const world = buildWorld(); // P2 → Locked, P3 → Empty atanmış; P1/P9 atamasız
  const repo = createInMemoryAuthzRepository(seedWorldStore(world));
  const lookups = { count: 0 };
  const assignments: AuthzRepository['assignments'] = {
    ...repo.assignments,
    get: (ctx, projectId) => {
      lookups.count += 1;
      return repo.assignments.get(ctx, projectId);
    },
  };
  return {
    world,
    lookups,
    port: createStubProjectsPort({ assignments }),
    tx: fakeTx(world.tenantId),
  };
}

describe('stub projects port: "known iff assigned" (K-19)', () => {
  it('findById returns a ref (key = id, no lead, not archived) for a uuid with a scheme assignment', async () => {
    // Arrange
    const { world, port, tx } = setup();
    const p2 = world.projects.P2.id;

    // Act
    const ref = await port.findById(tx, p2);

    // Assert
    expect(ref).toEqual({ id: p2, key: p2, leadId: null, archived: false });
  });

  it.each([
    ['an unassigned project of the tenant', (w: ReturnType<typeof buildWorld>) => w.projects.P1.id],
    ['a random uuid', () => uuidv7()],
  ])(
    'findById returns null for %s (BL-93: an uuid alone is not a project)',
    async (_label, idOf) => {
      // Arrange
      const { world, port, tx } = setup();

      // Act
      const ref = await port.findById(tx, idOf(world));

      // Assert
      expect(ref).toBeNull();
    },
  );

  it("another tenant's assignment does not make the project known (tenant scope from the handle)", async () => {
    // Arrange
    const { world, port } = setup();

    // Act
    const ref = await port.findById(fakeTx(uuidv7()), world.projects.P2.id);

    // Assert
    expect(ref).toBeNull();
  });

  it('findById returns null for a non-uuid without touching the repository', async () => {
    // Arrange
    const { port, tx, lookups } = setup();

    // Act
    const ref = await port.findById(tx, 'ORB');

    // Assert
    expect(ref).toBeNull();
    expect(lookups.count).toBe(0);
  });

  it('findByKey stays null and listAll stays empty until M1', async () => {
    // Arrange
    const { port, tx } = setup();

    // Act
    const [byKey, all] = await Promise.all([port.findByKey(tx, 'P2'), port.listAll(tx)]);

    // Assert
    expect({ byKey, all }).toEqual({ byKey: null, all: [] });
  });
});
