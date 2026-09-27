import { InternalError, uuidv7 } from '@orbit/core';
import { AUTHZ_EVENTS, type AuthzInvalidate } from '@orbit/contracts';
import { describe, expect, it } from 'vitest';

import {
  createCleanupCommands,
  type CleanupCommands,
} from '../../../src/application/cleanup.commands.js';
import type { CleanupTarget } from '../../../src/domain/cleanup.js';
import { fakeTx } from '../../../src/testing/index.js';
import { createHarness, type Harness } from '../helpers.js';

/**
 * A6b · BL-91: referential cleanup is an application command (`cleanup.commands.ts`), not consumer code. The command
 * deletes the FK-less references of a deleted owner (group / member / project / role — BG-41) in the caller's tx and
 * publishes exactly one `authz.changed{cleanup}` when something was removed; nothing removed → no event (idempotent
 * redelivery). In-memory repository + outbox (`test/unit/helpers.ts` world: qa → P1 VWR actor + Locked sprint.manage
 * grant; erin → Locked worklog.add grant; ivan → P2 DEV actor; P2 → 2 actors + Locked assignment).
 */
const NOW = '2026-09-15T12:00:00.000Z';
const ORPHAN_ROLE = '0199bbbb-0000-7000-8000-00000000000a';

interface CleanupPayload {
  change: {
    kind: 'cleanup';
    cause: CleanupTarget['cause'];
    removedActors: number;
    removedGrants: number;
    removedAssignments: number;
  };
  invalidate: AuthzInvalidate;
}

function setup(): { h: Harness; cleanup: CleanupCommands } {
  const h = createHarness();
  return { h, cleanup: createCleanupCommands({ repo: h.repo, outbox: h.outbox.port }) };
}

/** Full expected envelope: tenant aggregate, no actor/request (system cleanup), clock time. */
function cleanupEvent(h: Harness, payload: CleanupPayload) {
  return {
    eventId: expect.any(String),
    tenantId: h.world.tenantId,
    aggregateType: 'tenant_authz',
    aggregateId: h.world.tenantId,
    eventType: AUTHZ_EVENTS.changed,
    schemaVersion: 1,
    payload,
    actorId: null,
    requestId: null,
    occurredAt: NOW,
  };
}

const grantsOf = (h: Harness, granteeType: string, granteeId: string) =>
  [...h.store.grants.values()].filter(
    (g) => g.granteeType === granteeType && g.granteeId === granteeId,
  );
const actorsOf = (h: Harness, id: string) => h.store.actors.filter((a) => a.id === id);

/** `project_role` grant to a role id that no role row has — the BG-41 race leftover. */
async function insertRoleGrant(
  h: Harness,
  schemeId: string,
  roleId: string,
  permission: 'issue.delete' | 'worklog.add',
): Promise<void> {
  await h.repo.grants.insert(h.ctx(), {
    id: uuidv7(),
    schemeId,
    permission,
    granteeType: 'project_role',
    granteeId: roleId,
    condition: [],
    createdAt: h.clock.now(),
    createdBy: null,
  });
}

describe('cleanup command: removed rows and the single authz.changed{cleanup} (BL-91)', () => {
  it('group_deleted removes the group role-actor rows and group grants and publishes 1 event with a tenant gen bump', async () => {
    // Arrange
    const { h, cleanup } = setup();
    const qa = h.world.groups.qa.id;
    const p2Admins = h.world.groups['p2-admins'].id;

    // Act
    const result = await cleanup.run(h.ctx(), { cause: 'group_deleted', groupId: qa });

    // Assert
    expect(result).toEqual({ removed: { actors: 1, grants: 1, assignments: 0 }, published: true });
    expect(h.outbox.events).toEqual([
      cleanupEvent(h, {
        change: {
          kind: 'cleanup',
          cause: 'group_deleted',
          removedActors: 1,
          removedGrants: 1,
          removedAssignments: 0,
        },
        invalidate: { tenant: true },
      }),
    ]);
    expect({
      qaActors: actorsOf(h, qa),
      qaGrants: grantsOf(h, 'group', qa),
      otherGroupActors: actorsOf(h, p2Admins).length,
    }).toEqual({ qaActors: [], qaGrants: [], otherGroupActors: 1 });
  });

  it('member_removed of a user with a user grant (no actor rows) removes the grant and bumps user + tenant gens', async () => {
    // Arrange
    const { h, cleanup } = setup();
    const erin = h.world.users.erin;

    // Act
    const result = await cleanup.run(h.ctx(), { cause: 'member_removed', userId: erin });

    // Assert
    expect(result).toEqual({ removed: { actors: 0, grants: 1, assignments: 0 }, published: true });
    expect(h.outbox.events).toEqual([
      cleanupEvent(h, {
        change: {
          kind: 'cleanup',
          cause: 'member_removed',
          removedActors: 0,
          removedGrants: 1,
          removedAssignments: 0,
        },
        invalidate: { userIds: [erin], tenant: true },
      }),
    ]);
    expect(grantsOf(h, 'user', erin)).toEqual([]);
  });

  it('member_removed of a user with only an actor row removes it and bumps only the user gen (no tenant gen)', async () => {
    // Arrange
    const { h, cleanup } = setup();
    const ivan = h.world.users.ivan;

    // Act
    const result = await cleanup.run(h.ctx(), { cause: 'member_removed', userId: ivan });

    // Assert
    expect(result).toEqual({ removed: { actors: 1, grants: 0, assignments: 0 }, published: true });
    expect(h.outbox.events).toEqual([
      cleanupEvent(h, {
        change: {
          kind: 'cleanup',
          cause: 'member_removed',
          removedActors: 1,
          removedGrants: 0,
          removedAssignments: 0,
        },
        invalidate: { userIds: [ivan] },
      }),
    ]);
    expect(actorsOf(h, ivan)).toEqual([]);
  });

  it('project_deleted removes the project role-actor rows and its scheme assignment and bumps project + browse gens', async () => {
    // Arrange
    const { h, cleanup } = setup();
    const p2 = h.world.projects.P2.id;
    const p1 = h.world.projects.P1.id;
    const p1ActorsBefore = h.store.actors.filter((a) => a.projectId === p1).length;

    // Act
    const result = await cleanup.run(h.ctx(), { cause: 'project_deleted', projectId: p2 });

    // Assert
    expect(result).toEqual({ removed: { actors: 2, grants: 0, assignments: 1 }, published: true });
    expect(h.outbox.events).toEqual([
      cleanupEvent(h, {
        change: {
          kind: 'cleanup',
          cause: 'project_deleted',
          removedActors: 2,
          removedGrants: 0,
          removedAssignments: 1,
        },
        invalidate: { projectIds: [p2], browse: true },
      }),
    ]);
    expect({
      p2Actors: h.store.actors.filter((a) => a.projectId === p2),
      p2Assignment: h.store.assignments.has(`${h.world.tenantId}:${p2}`),
      p1Actors: h.store.actors.filter((a) => a.projectId === p1).length,
    }).toEqual({ p2Actors: [], p2Assignment: false, p1Actors: p1ActorsBefore });
  });

  it('role_deleted removes only that role’s project_role grants (other roles, user and group grants and all actor rows stay) and publishes invalidate {} (BG-41)', async () => {
    // Arrange
    const { h, cleanup } = setup();
    await insertRoleGrant(h, h.world.schemes.Locked.id, ORPHAN_ROLE, 'issue.delete');
    await insertRoleGrant(h, h.world.schemes.Default.id, ORPHAN_ROLE, 'worklog.add');
    const snapshot = () => ({
      otherRoleGrants: [...h.store.grants.values()]
        .filter((g) => g.granteeType === 'project_role' && g.granteeId !== ORPHAN_ROLE)
        .map((g) => g.id)
        .sort(),
      userAndGroupGrants: [...h.store.grants.values()]
        .filter((g) => g.granteeType === 'user' || g.granteeType === 'group')
        .map((g) => g.id)
        .sort(),
      actors: h.store.actors.length,
    });
    const before = snapshot();

    // Act
    const result = await cleanup.run(h.ctx(), { cause: 'role_deleted', roleId: ORPHAN_ROLE });

    // Assert
    expect(result).toEqual({ removed: { actors: 0, grants: 2, assignments: 0 }, published: true });
    expect(h.outbox.events).toEqual([
      cleanupEvent(h, {
        change: {
          kind: 'cleanup',
          cause: 'role_deleted',
          removedActors: 0,
          removedGrants: 2,
          removedAssignments: 0,
        },
        invalidate: {},
      }),
    ]);
    expect(grantsOf(h, 'project_role', ORPHAN_ROLE)).toEqual([]);
    expect(snapshot()).toEqual(before);
  });
});

describe('cleanup command: idempotency (redelivery removes nothing and publishes nothing)', () => {
  it.each<[string, (h: Harness) => CleanupTarget]>([
    ['group_deleted', (h) => ({ cause: 'group_deleted', groupId: h.world.groups.qa.id })],
    ['member_removed', (h) => ({ cause: 'member_removed', userId: h.world.users.erin })],
    ['project_deleted', (h) => ({ cause: 'project_deleted', projectId: h.world.projects.P2.id })],
    ['role_deleted', () => ({ cause: 'role_deleted', roleId: ORPHAN_ROLE })],
  ])(
    '%s run a second time returns zero counts, published:false, and the outbox still holds exactly 1 event',
    async (_, targetOf) => {
      // Arrange
      const { h, cleanup } = setup();
      await insertRoleGrant(h, h.world.schemes.Locked.id, ORPHAN_ROLE, 'issue.delete');
      const target = targetOf(h);
      await cleanup.run(h.ctx(), target);

      // Act
      const second = await cleanup.run(h.ctx(), target);

      // Assert
      expect(second).toEqual({
        removed: { actors: 0, grants: 0, assignments: 0 },
        published: false,
      });
      expect(h.outbox.ofType(AUTHZ_EVENTS.changed)).toHaveLength(1);
    },
  );
});

// A6b review (security LOW-3 / LOW-4): komut güncel duruma güvenir ve tenant'ı tutamaktan alır.
describe('cleanup command: current state and tenant handle (A6b review)', () => {
  it('role_deleted for a role that still exists removes nothing and publishes nothing (forged/stale role.deleted is a no-op)', async () => {
    // Arrange
    const { h, cleanup } = setup();
    const dev = h.world.roles.DEV.id;
    const before = grantsOf(h, 'project_role', dev).length;
    expect(before, 'world: DEV has project_role grants').toBeGreaterThan(0);

    // Act
    const result = await cleanup.run(h.ctx(), { cause: 'role_deleted', roleId: dev });

    // Assert
    expect({
      result,
      events: h.outbox.events.length,
      grants: grantsOf(h, 'project_role', dev).length,
    }).toEqual({
      result: { removed: { actors: 0, grants: 0, assignments: 0 }, published: false },
      events: 0,
      grants: before,
    });
  });

  it('run with a context whose claimed tenant differs from the tx handle → InternalError before any repository call (no event)', async () => {
    // Arrange — PG repository'si tenant'ı yalnızca tutamaktan okur (`forTenant(…, ctx.tx)`); in-memory fake bağlamı
    // ayrıca doğrular ve bu durumu gizler. Doğrulamayan kaydedici stub: komutun kendisi reddetmeli.
    const { h } = setup();
    const calls: string[] = [];
    const repo = {
      roleActors: {
        deleteByActor: async () => {
          calls.push('roleActors.deleteByActor');
          return 1;
        },
      },
      grants: {
        deleteByGrantee: async () => {
          calls.push('grants.deleteByGrantee');
          return [];
        },
      },
    } as unknown as Harness['repo'];
    const cleanup = createCleanupCommands({ repo, outbox: h.outbox.port });
    const forged = { tx: fakeTx(h.world.tenantId), tenantId: uuidv7() };

    // Act
    const error = await cleanup
      .run(forged, { cause: 'group_deleted', groupId: h.world.groups.qa.id })
      .then(
        () => null,
        (e: unknown) => e,
      );

    // Assert
    expect({
      error: error instanceof InternalError,
      calls,
      aggregates: h.outbox.events.map((e) => e.aggregateId),
    }).toEqual({ error: true, calls: [], aggregates: [] });
  });
});
