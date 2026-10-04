import { ValidationError, describeError, uuidv7, type EventEnvelope } from '@orbit/core';
import { AUTHZ_EVENTS, IDENTITY_EVENTS, type MembershipStatus } from '@orbit/contracts';
import { describe, expect, it } from 'vitest';

import { PROJECT_EVENTS, REFERENTIAL_CLEANUP_NAME } from '../../../src/index.js';
import {
  buildTestAuthzConsumers,
  createFakeIdentityPort,
  fakeTx,
} from '../../../src/testing/index.js';
import { capturingLogger, createHarness, type Harness } from '../helpers.js';

/**
 * A6b · `authz.referential-cleanup` consumer: parse + delegate only (BL-91).
 *  - K4 (decision b): a malformed payload of a listened type is NOT acked silently — the consumer writes one ERROR log
 *    per attempt (`{ eventId, eventType, tenantId, attempt, code: 'VALIDATION', issues: [{ path, code }] }`, no payload
 *    values) and throws `ValidationError` → worker retry → DLQ.
 *  - A7b (S3): subscriptions are `group.deleted`, `tenant_member.removed`, `tenant_member.invited` (new → `member_invited`
 *    reconciliation, BG-68) and `project.deleted`. The BG-41 `authz.changed{role.deleted}` subscription is REMOVED: the
 *    orphan it cleaned is now prevented by row locks (BG-66). The cleanup deps carry the identity read port (BG-67/68).
 */
const SENTINEL = 'SENTINEL-PAYLOAD-VALUE';
const SINCE = new Date('2026-09-20T10:00:00.000Z');
const at = (deltaMs: number): Date => new Date(SINCE.getTime() + deltaMs);
const RETURNING = '0199d000-0000-7000-8000-000000000002';

type ConsumersOptions = Parameters<typeof buildTestAuthzConsumers>[0];

function setup() {
  const h = createHarness();
  const log = capturingLogger();
  const consumers = buildTestAuthzConsumers({
    cache: h.cache,
    clock: h.clock,
    log,
    keyPrefix: 'test:authz',
    repo: h.repo,
    outbox: h.outbox.port,
    identity: createFakeIdentityPort(h.identityState),
  } as ConsumersOptions);
  const cleanup = consumers.find((c) => c.name === REFERENTIAL_CLEANUP_NAME);
  if (!cleanup) throw new Error(`${REFERENTIAL_CLEANUP_NAME} is not built`);
  const ctx = (attempt = 1) => ({ tx: fakeTx(h.world.tenantId), log, clock: h.clock, attempt });
  const envelope = (
    eventType: string,
    payload: unknown,
    occurredAt = h.clock.now().toISOString(),
  ): EventEnvelope => ({
    eventId: uuidv7(),
    tenantId: h.world.tenantId,
    aggregateType: 'test',
    aggregateId: uuidv7(),
    eventType,
    schemaVersion: 1,
    payload,
    actorId: null,
    requestId: null,
    occurredAt,
  });
  /** Every authz row the consumer could write (ids + actor rows) — compared before/after. */
  const storeSnapshot = () =>
    JSON.stringify({
      roles: [...h.store.roles.keys()].sort(),
      schemes: [...h.store.schemes.keys()].sort(),
      grants: [...h.store.grants.keys()].sort(),
      actors: h.store.actors,
      assignments: [...h.store.assignments.keys()].sort(),
    });
  return { h, log, cleanup, ctx, envelope, storeSnapshot };
}

const byLevel = (log: ReturnType<typeof capturingLogger>, level: 'warn' | 'error') =>
  log.entries.filter((e) => e.level === level);

const grantsOf = (h: Harness, granteeType: string, granteeId: string) =>
  [...h.store.grants.values()].filter(
    (g) => g.granteeType === granteeType && g.granteeId === granteeId,
  );

const invitedPayload = (userId: string) => ({
  userId,
  email: 'returning@example.test',
  isTenantAdmin: false,
  invitedBy: null,
});

function setMember(h: Harness, userId: string, status: MembershipStatus, since: Date): void {
  h.identityState.members.set(`${h.world.tenantId}:${userId}`, {
    status,
    isTenantAdmin: false,
    since,
  } as { status: MembershipStatus; isTenantAdmin: boolean });
}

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

describe('referential-cleanup: malformed payload of a listened type throws (K4) and leaks no payload value', () => {
  const MALFORMED: Array<[string, string, unknown, { path: unknown; code: string }]> = [
    [
      'group.deleted with a non-uuid groupId',
      IDENTITY_EVENTS.groupDeleted,
      { groupId: SENTINEL, name: SENTINEL, memberIds: [], bulk: false },
      { path: 'groupId', code: 'invalid_format' },
    ],
    [
      'tenant_member.removed without userId',
      IDENTITY_EVENTS.memberRemoved,
      { note: SENTINEL },
      { path: 'userId', code: 'invalid_type' },
    ],
    [
      'tenant_member.invited without userId',
      IDENTITY_EVENTS.memberInvited,
      { email: SENTINEL, isTenantAdmin: false, invitedBy: null },
      { path: 'userId', code: 'invalid_type' },
    ],
    [
      'tenant_member.invited with a non-uuid userId',
      IDENTITY_EVENTS.memberInvited,
      { userId: SENTINEL, email: SENTINEL, isTenantAdmin: false, invitedBy: null },
      { path: 'userId', code: 'invalid_format' },
    ],
    [
      'project.deleted with a numeric projectId',
      PROJECT_EVENTS.deleted,
      { projectId: 1, note: SENTINEL },
      { path: 'projectId', code: 'invalid_type' },
    ],
  ];

  it.each(MALFORMED)(
    '%s → handle rejects with ValidationError (code VALIDATION)',
    async (_, eventType, payload) => {
      // Arrange
      const { cleanup, ctx, envelope } = setup();

      // Act
      const error = await cleanup.handle(envelope(eventType, payload), ctx()).then(
        () => null,
        (e: unknown) => e,
      );

      // Assert
      expect(error).toBeInstanceOf(ValidationError);
      expect((error as ValidationError).code).toBe('VALIDATION');
    },
  );

  it.each(MALFORMED)(
    '%s → exactly 1 ERROR log with eventId/eventType/tenantId/attempt/code/issues(path+code only), no WARN',
    async (_, eventType, payload, issue) => {
      // Arrange
      const { h, log, cleanup, ctx, envelope } = setup();
      const event = envelope(eventType, payload);

      // Act
      await cleanup.handle(event, ctx()).catch(() => undefined);

      // Assert
      const errors = byLevel(log, 'error');
      expect(errors).toHaveLength(1);
      expect(errors[0]?.obj).toEqual({
        eventId: event.eventId,
        eventType,
        tenantId: h.world.tenantId,
        attempt: 1,
        code: 'VALIDATION',
        issues: expect.arrayContaining([issue]),
      });
      const issues = (errors[0]?.obj as { issues: object[] }).issues;
      expect(issues.map((i) => Object.keys(i).sort())).toEqual(issues.map(() => ['code', 'path']));
      expect(byLevel(log, 'warn')).toEqual([]);
    },
  );

  it.each(MALFORMED)(
    '%s → the sentinel payload value appears in neither the log, describeError(err), JSON.stringify(err) nor err.message',
    async (_, eventType, payload) => {
      // Arrange
      const { log, cleanup, ctx, envelope } = setup();

      // Act
      const error = await cleanup.handle(envelope(eventType, payload), ctx()).then(
        () => null,
        (e: unknown) => e,
      );

      // Assert
      expect(error).toBeInstanceOf(ValidationError);
      expect({
        log: JSON.stringify(log.entries).includes(SENTINEL),
        describeError: describeError(error).includes(SENTINEL),
        json: JSON.stringify(error).includes(SENTINEL),
        message: (error as Error).message.includes(SENTINEL),
      }).toEqual({ log: false, describeError: false, json: false, message: false });
    },
  );

  it.each(MALFORMED)(
    '%s → no repository write and no outbox event',
    async (_, eventType, payload) => {
      // Arrange
      const { h, cleanup, ctx, envelope, storeSnapshot } = setup();
      const before = storeSnapshot();

      // Act
      await cleanup.handle(envelope(eventType, payload), ctx()).catch(() => undefined);

      // Assert
      expect(storeSnapshot()).toBe(before);
      expect(h.outbox.events).toEqual([]);
    },
  );

  it('the ERROR log carries the runner attempt number (one log per attempt)', async () => {
    // Arrange
    const { log, cleanup, ctx, envelope } = setup();
    const event = envelope(IDENTITY_EVENTS.groupDeleted, {
      groupId: SENTINEL,
      name: 'x',
      memberIds: [],
      bulk: false,
    });

    // Act
    for (const attempt of [1, 2, 3])
      await cleanup.handle(event, ctx(attempt)).catch(() => undefined);

    // Assert
    expect(byLevel(log, 'error').map((e) => (e.obj as { attempt?: unknown }).attempt)).toEqual([
      1, 2, 3,
    ]);
  });
});

describe('referential-cleanup: subscription (A7b S3)', () => {
  it('listens to group.deleted, tenant_member.removed, tenant_member.invited and project.deleted — and not to authz.changed', () => {
    // Arrange
    const { cleanup } = setup();

    // Act
    const eventTypes = cleanup.eventTypes === '*' ? ['*'] : [...cleanup.eventTypes].sort();

    // Assert
    expect(eventTypes).toEqual(
      [
        IDENTITY_EVENTS.groupDeleted,
        IDENTITY_EVENTS.memberRemoved,
        IDENTITY_EVENTS.memberInvited,
        PROJECT_EVENTS.deleted,
      ].sort(),
    );
  });
});

describe('referential-cleanup: an authz.changed envelope handed over anyway is a no-op (the BG-41 path is gone)', () => {
  /** Orphan `project_role` grant to a role id with no role row — what BG-41's consumer path used to delete. */
  function plantOrphanRoleGrant(h: Harness, roleId: string): void {
    const id = uuidv7();
    h.store.grants.set(id, {
      tenantId: h.world.tenantId,
      id,
      schemeId: h.world.schemes.Locked.id,
      permission: 'issue.delete',
      granteeType: 'project_role',
      granteeId: roleId,
      condition: [],
      createdAt: h.clock.now(),
      createdBy: null,
    });
  }

  it.each<[string, (h: Harness, orphanRole: string) => unknown]>([
    [
      'role.deleted (for a role that has an orphan grant)',
      (_h, orphanRole) => ({
        change: { kind: 'role.deleted', roleId: orphanRole, name: 'QA Leads', builtinKey: null },
        invalidate: { tenant: true },
      }),
    ],
    [
      'role.deleted with a non-uuid roleId (no longer parsed → no K4 error)',
      () => ({
        change: { kind: 'role.deleted', roleId: SENTINEL, name: SENTINEL, builtinKey: null },
        invalidate: { tenant: true },
      }),
    ],
    [
      'role.created',
      (h) => ({
        change: {
          kind: 'role.created',
          roleId: h.world.roles.VWR.id,
          name: 'Viewers',
          builtinKey: 'viewer',
        },
        invalidate: {},
      }),
    ],
    [
      'cleanup (its own event)',
      () => ({
        change: {
          kind: 'cleanup',
          cause: 'member_removed',
          removedActors: 1,
          removedGrants: 0,
          removedAssignments: 0,
        },
        invalidate: {},
      }),
    ],
    ['a payload without change.kind', () => ({ note: SENTINEL })],
  ])('%s → resolves, removes nothing, publishes nothing, logs no error', async (_, payloadOf) => {
    // Arrange
    const { h, log, cleanup, ctx, envelope, storeSnapshot } = setup();
    const orphanRole = uuidv7();
    plantOrphanRoleGrant(h, orphanRole);
    const before = storeSnapshot();

    // Act
    const handled = cleanup.handle(envelope(AUTHZ_EVENTS.changed, payloadOf(h, orphanRole)), ctx());

    // Assert
    await expect(handled).resolves.toBeUndefined();
    expect(storeSnapshot()).toBe(before);
    expect(h.outbox.events).toEqual([]);
    expect(byLevel(log, 'error')).toEqual([]);
  });
});

describe('referential-cleanup: legacy UPPER-case ids (stream messages from before A6a)', () => {
  it.each<
    [string, (h: Harness) => { eventType: string; payload: unknown }, (h: Harness) => object]
  >([
    [
      'group.deleted with an UPPER-case groupId (group gone) removes the lower-case actor/grant rows; event payload canonical',
      (h) => {
        h.identityState.groups.delete(`${h.world.tenantId}:${h.world.groups.qa.id}`);
        return {
          eventType: IDENTITY_EVENTS.groupDeleted,
          payload: {
            groupId: h.world.groups.qa.id.toUpperCase(),
            name: 'qa',
            memberIds: [h.world.users.carol.toUpperCase()],
            bulk: false,
          },
        };
      },
      () => ({
        change: {
          kind: 'cleanup',
          cause: 'group_deleted',
          removedActors: 1,
          removedGrants: 1,
          removedAssignments: 0,
        },
        invalidate: { tenant: true },
      }),
    ],
    [
      'tenant_member.removed with an UPPER-case userId (membership gone) removes the lower-case user grant; event userIds lower-case',
      (h) => {
        h.identityState.members.delete(`${h.world.tenantId}:${h.world.users.erin}`);
        return {
          eventType: IDENTITY_EVENTS.memberRemoved,
          payload: { userId: h.world.users.erin.toUpperCase(), removedBy: null },
        };
      },
      (h) => ({
        change: {
          kind: 'cleanup',
          cause: 'member_removed',
          removedActors: 0,
          removedGrants: 1,
          removedAssignments: 0,
        },
        invalidate: { userIds: [h.world.users.erin], tenant: true },
      }),
    ],
    [
      'project.deleted with an UPPER-case projectId removes the lower-case rows; event projectIds lower-case',
      (h) => ({
        eventType: PROJECT_EVENTS.deleted,
        payload: { projectId: h.world.projects.P2.id.toUpperCase() },
      }),
      (h) => ({
        change: {
          kind: 'cleanup',
          cause: 'project_deleted',
          removedActors: 2,
          removedGrants: 0,
          removedAssignments: 1,
        },
        invalidate: { projectIds: [h.world.projects.P2.id], browse: true },
      }),
    ],
  ])('%s', async (_, messageOf, expectedPayloadOf) => {
    // Arrange
    const { h, cleanup, ctx, envelope } = setup();
    const { eventType, payload } = messageOf(h);

    // Act
    await cleanup.handle(envelope(eventType, payload), ctx());

    // Assert
    expect(h.outbox.events.map((e) => e.payload)).toEqual([expectedPayloadOf(h)]);
  });

  it('group.deleted with an UPPER-case groupId of a group that is gone leaves no actor or grant row of that group', async () => {
    // Arrange
    const { h, cleanup, ctx, envelope } = setup();
    const qa = h.world.groups.qa.id;
    h.identityState.groups.delete(`${h.world.tenantId}:${qa}`);

    // Act
    await cleanup.handle(
      envelope(IDENTITY_EVENTS.groupDeleted, {
        groupId: qa.toUpperCase(),
        name: 'qa',
        memberIds: [],
        bulk: true,
      }),
      ctx(),
    );

    // Assert
    expect({
      actors: h.store.actors.filter((a) => a.id.toLowerCase() === qa),
      grants: [...h.store.grants.values()].filter((g) => g.granteeId?.toLowerCase() === qa),
    }).toEqual({ actors: [], grants: [] });
  });
});

describe('referential-cleanup: group.deleted for a group that still exists (BG-67)', () => {
  it('a group.deleted envelope naming a live group removes nothing and publishes nothing', async () => {
    // Arrange — sızmış Redis kimliği / elle düzenlenmiş DLQ kaydı senaryosu
    const { h, cleanup, ctx, envelope, storeSnapshot } = setup();
    const before = storeSnapshot();

    // Act
    await cleanup.handle(
      envelope(IDENTITY_EVENTS.groupDeleted, {
        groupId: h.world.groups.qa.id,
        name: 'qa',
        memberIds: [h.world.users.carol],
        bulk: false,
      }),
      ctx(),
    );

    // Assert
    expect({ store: storeSnapshot(), events: h.outbox.events }).toEqual({
      store: before,
      events: [],
    });
  });
});

describe('referential-cleanup: tenant_member.invited reconciles leftovers of an earlier membership (BG-68)', () => {
  it('re-invited user: leftover role actors from before the invite do not grant project.admin', async () => {
    // Arrange — P2 (Locked): project.admin ← project_role ADM. Önceki üyelikten kalan ADM aktörü (removed event'i
    // işlenmeden yeniden davet); yeni üyelik `since` anında başladı.
    const { h, cleanup, ctx, envelope } = setup();
    const p2 = h.world.projects.P2.id;
    const actor = { userId: RETURNING, kind: 'user' as const };
    setMember(h, RETURNING, 'active', SINCE);
    plantActor(h, p2, h.world.roles.ADM.id, RETURNING, at(-1));
    const canAdmin = async () => {
      h.authz.loader.clearL1();
      return h.authz.can(h.ctx(), actor, 'project.admin', { projectId: p2 });
    };
    expect(await canAdmin()).toBe(true); // ön koşul: kalıntı bugün yetki veriyor

    // Act
    await cleanup.handle(envelope(IDENTITY_EVENTS.memberInvited, invitedPayload(RETURNING)), ctx());

    // Assert
    expect(await canAdmin()).toBe(false);
  });

  it('tenant_member.invited publishes one cleanup event with cause member_invited and the user (+ tenant) gens', async () => {
    // Arrange
    const { h, cleanup, ctx, envelope } = setup();
    setMember(h, RETURNING, 'invited', SINCE);
    plantActor(h, h.world.projects.P1.id, h.world.roles.DEV.id, RETURNING, at(-1));

    // Act
    await cleanup.handle(envelope(IDENTITY_EVENTS.memberInvited, invitedPayload(RETURNING)), ctx());

    // Assert
    expect(h.outbox.events.map((e) => e.payload)).toEqual([
      {
        change: {
          kind: 'cleanup',
          cause: 'member_invited',
          removedActors: 1,
          removedGrants: 0,
          removedAssignments: 0,
        },
        invalidate: { userIds: [RETURNING] },
      },
    ]);
  });

  it.each([
    ['far in the past', '2000-01-01T00:00:00.000Z'],
    ['far in the future', '2100-01-01T00:00:00.000Z'],
  ])(
    'the envelope carries no boundary: occurredAt %s does not change what is removed (the boundary is the membership since)',
    async (_, occurredAt) => {
      // Arrange
      const { h, cleanup, ctx, envelope } = setup();
      const { P1, P2 } = h.world.projects;
      setMember(h, RETURNING, 'invited', SINCE);
      plantActor(h, P1.id, h.world.roles.DEV.id, RETURNING, at(-1));
      plantActor(h, P2.id, h.world.roles.DEV.id, RETURNING, at(+1));

      // Act
      await cleanup.handle(
        envelope(IDENTITY_EVENTS.memberInvited, invitedPayload(RETURNING), occurredAt),
        ctx(),
      );

      // Assert
      expect(h.store.actors.filter((a) => a.id === RETURNING).map((a) => a.projectId)).toEqual([
        P2.id,
      ]);
    },
  );

  it('a user grant from the earlier membership is removed too (user grants follow the same since rule)', async () => {
    // Arrange
    const { h, cleanup, ctx, envelope } = setup();
    const erin = h.world.users.erin; // dünya: Locked worklog.add (2026-09-15)
    setMember(h, erin, 'invited', SINCE);

    // Act
    await cleanup.handle(envelope(IDENTITY_EVENTS.memberInvited, invitedPayload(erin)), ctx());

    // Assert
    expect(grantsOf(h, 'user', erin)).toEqual([]);
  });
});
