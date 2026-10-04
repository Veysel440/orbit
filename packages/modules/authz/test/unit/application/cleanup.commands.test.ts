import { InternalError, uuidv7 } from '@orbit/core';
import { AUTHZ_EVENTS, type AuthzInvalidate, type MembershipStatus } from '@orbit/contracts';
import { describe, expect, it } from 'vitest';

import {
  createCleanupCommands,
  type CleanupCommands,
} from '../../../src/application/cleanup.commands.js';
import type { CleanupTarget } from '../../../src/domain/cleanup.js';
import { createFakeIdentityPort, fakeTx } from '../../../src/testing/index.js';
import { createHarness, type Harness } from '../helpers.js';

/**
 * A6b · BL-91 + A7b · BG-67 / BG-68: referential cleanup is an application command (`cleanup.commands.ts`). It deletes
 * the FK-less references of a deleted owner in the caller's tx and publishes exactly one `authz.changed{cleanup}` when
 * something was removed; nothing removed → no event (idempotent redelivery). A7b: the command trusts the CURRENT state
 * read through the identity port, not the event:
 *  - `group_deleted`: the group still exists (`groupsExist`) → nothing removed (forged / stale event; BG-67);
 *  - `member_removed` / `member_invited` (reconciliation, BG-68): no membership → every user actor/grant row of the
 *    user; membership present → only rows created before `since` (the membership's created_at) — leftovers of an
 *    earlier membership never survive a re-invite.
 * `role_deleted` is no longer a domain target (BG-66 row locks; the cause stays in contracts for old events).
 * World (`test/unit/helpers.ts`): qa → P1 VWR actor + Locked sprint.manage grant; erin → Locked worklog.add grant;
 * ivan → P2 DEV actor; P2 → 2 actors + Locked assignment.
 */
const NOW = '2026-09-15T12:00:00.000Z';
const SINCE = new Date('2026-09-20T10:00:00.000Z');
const at = (deltaMs: number): Date => new Date(SINCE.getTime() + deltaMs);
/** Re-invited user (no world rows; every row of theirs is planted by the test). */
const RETURNING = '0199d000-0000-7000-8000-000000000001';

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

type CleanupDeps = Parameters<typeof createCleanupCommands>[0];

function setup(): { h: Harness; cleanup: CleanupCommands } {
  const h = createHarness();
  const deps = {
    repo: h.repo,
    outbox: h.outbox.port,
    identity: createFakeIdentityPort(h.identityState),
  } as CleanupDeps;
  return { h, cleanup: createCleanupCommands(deps) };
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

const forgetGroup = (h: Harness, groupId: string) =>
  h.identityState.groups.delete(`${h.world.tenantId}:${groupId}`);
const forgetMember = (h: Harness, userId: string) =>
  h.identityState.members.delete(`${h.world.tenantId}:${userId}`);

/** Membership with `since` (spec "Sahteler": value `{ status, isTenantAdmin, since?: Date }`). */
function setMember(h: Harness, userId: string, status: MembershipStatus, since: Date): void {
  h.identityState.members.set(`${h.world.tenantId}:${userId}`, {
    status,
    isTenantAdmin: false,
    since,
  } as { status: MembershipStatus; isTenantAdmin: boolean });
}

/** Actor row with its creation time (A7b: in-memory `ActorRow.createdAt`, the fake's `createdBefore` filter reads it). */
function plantActor(
  h: Harness,
  projectId: string,
  roleId: string,
  userId: string,
  createdAt: Date,
) {
  h.store.actors.push({
    tenantId: h.world.tenantId,
    projectId,
    roleId,
    type: 'user',
    id: userId,
    createdAt,
  } as (typeof h.store.actors)[number]);
}

function plantUserGrant(
  h: Harness,
  schemeId: string,
  userId: string,
  permission: 'worklog.add' | 'issue.delete',
  createdAt: Date,
): string {
  const id = uuidv7();
  h.store.grants.set(id, {
    tenantId: h.world.tenantId,
    id,
    schemeId,
    permission,
    granteeType: 'user',
    granteeId: userId,
    condition: [],
    createdAt,
    createdBy: null,
  });
  return id;
}

describe('cleanup command: removed rows and the single authz.changed{cleanup} (BL-91)', () => {
  it('group_deleted of a group that is gone removes its role-actor rows and group grants and publishes 1 event with a tenant gen bump', async () => {
    // Arrange
    const { h, cleanup } = setup();
    const qa = h.world.groups.qa.id;
    const p2Admins = h.world.groups['p2-admins'].id;
    forgetGroup(h, qa);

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

  it('member_removed of a former member with a user grant (no actor rows) removes the grant and bumps user + tenant gens', async () => {
    // Arrange
    const { h, cleanup } = setup();
    const erin = h.world.users.erin;
    forgetMember(h, erin);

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

  it('member_removed of a former member with only an actor row removes it and bumps only the user gen (no tenant gen)', async () => {
    // Arrange
    const { h, cleanup } = setup();
    const ivan = h.world.users.ivan;
    forgetMember(h, ivan);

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
});

describe('BG-67: group_deleted trusts the identity port, not the event', () => {
  it('group_deleted for a group that still exists removes nothing and publishes nothing (forged / stale group.deleted is a no-op)', async () => {
    // Arrange — qa yaşıyor (identity port'ta var)
    const { h, cleanup } = setup();
    const qa = h.world.groups.qa.id;
    const before = { actors: actorsOf(h, qa).length, grants: grantsOf(h, 'group', qa).length };

    // Act
    const result = await cleanup.run(h.ctx(), { cause: 'group_deleted', groupId: qa });

    // Assert
    expect({
      result,
      events: h.outbox.events.length,
      actors: actorsOf(h, qa).length,
      grants: grantsOf(h, 'group', qa).length,
    }).toEqual({
      result: { removed: { actors: 0, grants: 0, assignments: 0 }, published: false },
      events: 0,
      actors: before.actors,
      grants: before.grants,
    });
  });
});

describe('BG-68: membership reconciliation — member_removed and member_invited remove only rows older than the membership', () => {
  it('member_invited of a re-invited user removes the actor and grant rows created before the invite, keeps the newer ones and bumps user + tenant gens', async () => {
    // Arrange
    const { h, cleanup } = setup();
    const { P1, P2 } = h.world.projects;
    const dev = h.world.roles.DEV.id;
    setMember(h, RETURNING, 'invited', SINCE);
    plantActor(h, P1.id, dev, RETURNING, at(-1));
    plantActor(h, P2.id, dev, RETURNING, at(+1));
    plantUserGrant(h, h.world.schemes.Empty.id, RETURNING, 'worklog.add', at(-1));
    const kept = plantUserGrant(h, h.world.schemes.Locked.id, RETURNING, 'issue.delete', at(+1));

    // Act
    const result = await cleanup.run(h.ctx(), { cause: 'member_invited', userId: RETURNING });

    // Assert
    expect(result).toEqual({ removed: { actors: 1, grants: 1, assignments: 0 }, published: true });
    expect(h.outbox.events).toEqual([
      cleanupEvent(h, {
        change: {
          kind: 'cleanup',
          cause: 'member_invited',
          removedActors: 1,
          removedGrants: 1,
          removedAssignments: 0,
        },
        invalidate: { userIds: [RETURNING], tenant: true },
      }),
    ]);
    expect({
      actorProjects: actorsOf(h, RETURNING).map((a) => a.projectId),
      grantIds: grantsOf(h, 'user', RETURNING).map((g) => g.id),
    }).toEqual({ actorProjects: [P2.id], grantIds: [kept] });
  });

  it('boundary: an actor row created 1 ms before since is removed; rows created exactly at since and 1 ms after are kept', async () => {
    // Arrange
    const { h, cleanup } = setup();
    const { P1, P2, P3 } = h.world.projects;
    const dev = h.world.roles.DEV.id;
    setMember(h, RETURNING, 'active', SINCE);
    plantActor(h, P1.id, dev, RETURNING, at(-1));
    plantActor(h, P2.id, dev, RETURNING, at(0));
    plantActor(h, P3.id, dev, RETURNING, at(+1));

    // Act
    const result = await cleanup.run(h.ctx(), { cause: 'member_invited', userId: RETURNING });

    // Assert
    expect({
      removed: result.removed.actors,
      left: actorsOf(h, RETURNING)
        .map((a) => a.projectId)
        .sort(),
    }).toEqual({ removed: 1, left: [P2.id, P3.id].sort() });
  });

  it('member_removed processed after the user was already re-invited removes only the rows of the earlier membership', async () => {
    // Arrange — removed event DLQ'da beklerken kullanıcı yeniden davet edildi; yeni üyelikle verilen rol kalmalı
    const { h, cleanup } = setup();
    const { P1, P2 } = h.world.projects;
    const dev = h.world.roles.DEV.id;
    setMember(h, RETURNING, 'active', SINCE);
    plantActor(h, P1.id, dev, RETURNING, at(-60_000));
    plantActor(h, P2.id, dev, RETURNING, at(+60_000));

    // Act
    const result = await cleanup.run(h.ctx(), { cause: 'member_removed', userId: RETURNING });

    // Assert
    expect({
      removed: result.removed,
      left: actorsOf(h, RETURNING).map((a) => a.projectId),
    }).toEqual({ removed: { actors: 1, grants: 0, assignments: 0 }, left: [P2.id] });
  });

  it('member_invited when no membership exists (the invite was undone) removes every actor and grant row of the user written before the cleanup transaction', async () => {
    // Arrange — sınır 'tx_start' (BL-201): temizlik anı satırlardan SONRA, açıkça (duvar saatine bağlı değil)
    const { h, cleanup } = setup();
    h.store.now = () => at(+2);
    const { P1, P2 } = h.world.projects;
    const dev = h.world.roles.DEV.id;
    plantActor(h, P1.id, dev, RETURNING, at(-1));
    plantActor(h, P2.id, dev, RETURNING, at(+1));
    plantUserGrant(h, h.world.schemes.Empty.id, RETURNING, 'worklog.add', at(+1));

    // Act
    const result = await cleanup.run(h.ctx(), { cause: 'member_invited', userId: RETURNING });

    // Assert
    expect({
      removed: result.removed,
      actors: actorsOf(h, RETURNING),
      grants: grantsOf(h, 'user', RETURNING),
    }).toEqual({ removed: { actors: 2, grants: 1, assignments: 0 }, actors: [], grants: [] });
  });

  it('BL-201: member_removed with no membership removes only rows created before the cleanup transaction began; an actor and a grant stamped at or after it (re-invite committed in the window) are kept', async () => {
    // Arrange — sınır 'tx_start': fake'te store.now() (Drizzle: `created_at < now()`); üyelik yok (okuma anında)
    const { h, cleanup } = setup();
    const { P1, P2, P3 } = h.world.projects;
    const dev = h.world.roles.DEV.id;
    h.store.now = () => SINCE;
    plantActor(h, P1.id, dev, RETURNING, at(-1));
    plantActor(h, P2.id, dev, RETURNING, at(0));
    plantActor(h, P3.id, dev, RETURNING, at(+1));
    plantUserGrant(h, h.world.schemes.Empty.id, RETURNING, 'worklog.add', at(-1));
    const kept = plantUserGrant(h, h.world.schemes.Locked.id, RETURNING, 'issue.delete', at(+1));

    // Act
    const result = await cleanup.run(h.ctx(), { cause: 'member_removed', userId: RETURNING });

    // Assert
    expect({
      removed: result.removed,
      actorProjects: actorsOf(h, RETURNING)
        .map((a) => a.projectId)
        .sort(),
      grantIds: grantsOf(h, 'user', RETURNING).map((g) => g.id),
    }).toEqual({
      removed: { actors: 1, grants: 1, assignments: 0 },
      actorProjects: [P2.id, P3.id].sort(),
      grantIds: [kept],
    });
  });

  it('member_invited of a first-time member with no older rows removes nothing and publishes nothing', async () => {
    // Arrange
    const { h, cleanup } = setup();
    setMember(h, RETURNING, 'invited', SINCE);
    plantActor(h, h.world.projects.P1.id, h.world.roles.DEV.id, RETURNING, at(+1));

    // Act
    const result = await cleanup.run(h.ctx(), { cause: 'member_invited', userId: RETURNING });

    // Assert
    expect({ result, events: h.outbox.events.length }).toEqual({
      result: { removed: { actors: 0, grants: 0, assignments: 0 }, published: false },
      events: 0,
    });
  });
});

describe('cleanup command: idempotency (redelivery removes nothing and publishes nothing)', () => {
  it.each<[string, (h: Harness) => CleanupTarget]>([
    [
      'group_deleted',
      (h) => {
        forgetGroup(h, h.world.groups.qa.id);
        return { cause: 'group_deleted', groupId: h.world.groups.qa.id };
      },
    ],
    [
      'member_removed',
      (h) => {
        forgetMember(h, h.world.users.erin);
        return { cause: 'member_removed', userId: h.world.users.erin };
      },
    ],
    ['project_deleted', (h) => ({ cause: 'project_deleted', projectId: h.world.projects.P2.id })],
    [
      'member_invited',
      (h) => {
        setMember(h, RETURNING, 'invited', SINCE);
        plantActor(h, h.world.projects.P1.id, h.world.roles.DEV.id, RETURNING, at(-1));
        return { cause: 'member_invited', userId: RETURNING };
      },
    ],
  ])(
    '%s run a second time returns zero counts, published:false, and the outbox still holds exactly 1 event',
    async (_, targetOf) => {
      // Arrange
      const { h, cleanup } = setup();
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

// A6b review (security LOW-4): komut tenant'ı tutamaktan alır.
describe('cleanup command: tenant handle (A6b review)', () => {
  it('run with a context whose claimed tenant differs from the tx handle → InternalError before any repository or identity call (no event)', async () => {
    // Arrange — PG repository'si tenant'ı yalnızca tutamaktan okur (`forTenant(…, ctx.tx)`); in-memory fake bağlamı
    // ayrıca doğrular ve bu durumu gizler. Doğrulamayan kaydedici stub'lar: komutun kendisi reddetmeli.
    const { h } = setup();
    const calls: string[] = [];
    const record =
      <T>(name: string, value: T) =>
      async () => {
        calls.push(name);
        return value;
      };
    const repo = {
      roleActors: { deleteByActor: record('roleActors.deleteByActor', 1) },
      grants: { deleteByGrantee: record('grants.deleteByGrantee', []) },
    } as unknown as Harness['repo'];
    const identity = {
      groupsExist: record('identity.groupsExist', new Set<string>()),
      getMemberships: record('identity.getMemberships', new Map()),
    };
    const cleanup = createCleanupCommands({
      repo,
      outbox: h.outbox.port,
      identity,
    } as unknown as CleanupDeps);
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
