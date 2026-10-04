import { uuidv7, type EventEnvelope } from '@orbit/core';
import { AUTHZ_EVENTS, IDENTITY_EVENTS, type MembershipStatus } from '@orbit/contracts';
import type { TenantTx } from '@orbit/db';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { REFERENTIAL_CLEANUP_NAME } from '../../src/index.js';
import { createHarness, type Harness } from './harness.js';

/**
 * A7b · BG-67 / BG-68 (real Postgres, orbit_app + RLS): `authz.referential-cleanup` runs in the event tenant's tx and
 * trusts the CURRENT state read through the identity port (fake here; identity's own locks are tested in identity and
 * apps/api):
 *  - BG-67: `group.deleted` for a group that still exists removes nothing (forged / stale event);
 *  - BG-68: `tenant_member.invited` (new subscription) and `tenant_member.removed` reconcile — no membership → every
 *    user actor/grant row of the user; membership present → only rows with `created_at < since` (DB rows, µs).
 * The BG-41 `authz.changed{role.deleted}` path is gone (BG-66 row locks: `role-delete.concurrency.test.ts`).
 * Row `created_at` values are set through the truth (migrator) connection (a7b-spec); data rows themselves are written
 * by the repository under orbit_app. Every test has its own tenant; teardown removes the tenant's authz rows.
 */
let h: Harness;
const tenants: string[] = [];

beforeAll(async () => {
  h = await createHarness();
});

afterEach(async () => {
  for (const tenantId of tenants.splice(0)) await h.deleteTenant(tenantId);
});

afterAll(async () => {
  await h.close();
});

const SINCE = '2026-10-01T00:00:00.000Z';

interface Arena {
  tenantId: string;
  admin: string;
  defaultSchemeId: string;
  adminRoleId: string;
  devRoleId: string;
}

async function arena(): Promise<Arena> {
  const tenantId = await h.createTenantRow();
  tenants.push(tenantId);
  const admin = uuidv7();
  h.identity.members.set(`${tenantId}:${admin}`, { status: 'active', isTenantAdmin: true });
  const provisioned = await h.db.tenant(tenantId, (tx) =>
    h.authz.provisionTenantDefaults(tx, { tenantId, actorId: admin }),
  );
  return {
    tenantId,
    admin,
    defaultSchemeId: provisioned.defaultSchemeId,
    adminRoleId: provisioned.roleIds.admin,
    devRoleId: provisioned.roleIds.developer,
  };
}

function setMember(a: Arena, userId: string, status: MembershipStatus, since: string): void {
  h.identity.members.set(`${a.tenantId}:${userId}`, {
    status,
    isTenantAdmin: false,
    since: new Date(since),
  } as { status: MembershipStatus; isTenantAdmin: boolean });
}

const ctxOf = (a: Arena, tx: TenantTx) => ({ tx, tenantId: a.tenantId });

async function addActor(
  a: Arena,
  projectId: string,
  roleId: string,
  actor: { type: 'user' | 'group'; id: string },
) {
  await h.db.tenant(a.tenantId, (tx) =>
    h.repo.roleActors.insertMany(ctxOf(a, tx), projectId, roleId, [actor], null),
  );
}

async function addGrant(
  a: Arena,
  granteeType: 'user' | 'group',
  granteeId: string,
  permission: 'worklog.add' | 'sprint.manage' | 'issue.delete',
): Promise<string> {
  const id = uuidv7();
  await h.db.tenant(a.tenantId, (tx) =>
    h.repo.grants.insert(ctxOf(a, tx), {
      id,
      schemeId: a.defaultSchemeId,
      permission,
      granteeType,
      granteeId,
      condition: [],
      createdBy: null,
    }),
  );
  return id;
}

/** `created_at` = SINCE + offset µs (truth). */
async function stampActor(a: Arena, projectId: string, actorId: string, offsetMicros: number) {
  await h.truth`
    UPDATE project_role_actors SET created_at = ${SINCE}::text::timestamptz + (${offsetMicros}::int * interval '1 microsecond')
     WHERE tenant_id = ${a.tenantId} AND project_id = ${projectId} AND actor_id = ${actorId}`;
}

async function stampGrant(grantId: string, offsetMicros: number) {
  await h.truth`
    UPDATE permission_grants SET created_at = ${SINCE}::text::timestamptz + (${offsetMicros}::int * interval '1 microsecond')
     WHERE id = ${grantId}`;
}

function cleanupConsumer() {
  const consumer = h.consumers.find((c) => c.name === REFERENTIAL_CLEANUP_NAME);
  if (!consumer) throw new Error(`${REFERENTIAL_CLEANUP_NAME} is not built`);
  return consumer;
}

function envelope(tenantId: string, eventType: string, payload: unknown): EventEnvelope {
  return {
    eventId: uuidv7(),
    tenantId,
    aggregateType: 'test',
    aggregateId: uuidv7(),
    eventType,
    schemaVersion: 1,
    payload,
    actorId: null,
    requestId: null,
    occurredAt: h.clock.now().toISOString(),
  };
}

/** Runs the consumer the way the worker runner does: in the event tenant's `db.tenant` tx (orbit_app, RLS). */
function deliver(event: EventEnvelope, attempt = 1): Promise<void> {
  return h.db.tenant(event.tenantId, (tx) =>
    cleanupConsumer().handle(event, { tx, log: h.log, clock: h.clock, attempt }),
  );
}

const invited = (tenantId: string, userId: string) =>
  envelope(tenantId, IDENTITY_EVENTS.memberInvited, {
    userId,
    email: 'returning@example.test',
    isTenantAdmin: false,
    invitedBy: null,
  });

/** Truth (migrator) — verification only. */
async function rowsOf(a: Arena, id: string) {
  const actors = await h.truth<Array<{ project_id: string }>>`
    SELECT project_id FROM project_role_actors WHERE tenant_id = ${a.tenantId} AND actor_id = ${id} ORDER BY project_id`;
  const grants = await h.truth<Array<{ id: string }>>`
    SELECT id FROM permission_grants WHERE tenant_id = ${a.tenantId} AND grantee_id = ${id} ORDER BY id`;
  return { actors: actors.map((r) => r.project_id), grants: grants.map((r) => r.id) };
}

async function cleanupChanges(tenantId: string) {
  return (await h.outboxEvents(tenantId))
    .filter((e) => e.eventType === AUTHZ_EVENTS.changed)
    .map((e) => e.payload as { change: { kind: string }; invalidate: unknown })
    .filter((p) => p.change.kind === 'cleanup');
}

describe('BG-67: group.deleted trusts the identity port, not the event', () => {
  it('group.deleted for a group that still exists removes neither its actor rows nor its grants and writes no outbox row', async () => {
    // Arrange
    const a = await arena();
    const group = uuidv7();
    h.identity.groups.set(`${a.tenantId}:${group}`, new Set());
    const project = uuidv7();
    await addActor(a, project, a.devRoleId, { type: 'group', id: group });
    const grant = await addGrant(a, 'group', group, 'sprint.manage');

    // Act
    await deliver(
      envelope(a.tenantId, IDENTITY_EVENTS.groupDeleted, {
        groupId: group,
        name: 'g',
        memberIds: [],
        bulk: false,
      }),
    );

    // Assert
    expect({ rows: await rowsOf(a, group), cleanups: await cleanupChanges(a.tenantId) }).toEqual({
      rows: { actors: [project], grants: [grant] },
      cleanups: [],
    });
  });

  it('group.deleted after the group is gone removes its actor rows and grants and writes 1 cleanup row (tenant gen)', async () => {
    // Arrange
    const a = await arena();
    const group = uuidv7();
    await addActor(a, uuidv7(), a.devRoleId, { type: 'group', id: group });
    await addGrant(a, 'group', group, 'sprint.manage');

    // Act
    await deliver(
      envelope(a.tenantId, IDENTITY_EVENTS.groupDeleted, {
        groupId: group,
        name: 'g',
        memberIds: [],
        bulk: true,
      }),
    );

    // Assert
    expect({ rows: await rowsOf(a, group), cleanups: await cleanupChanges(a.tenantId) }).toEqual({
      rows: { actors: [], grants: [] },
      cleanups: [
        {
          change: {
            kind: 'cleanup',
            cause: 'group_deleted',
            removedActors: 1,
            removedGrants: 1,
            removedAssignments: 0,
          },
          invalidate: { tenant: true },
        },
      ],
    });
  });
});

describe('BG-68: membership reconciliation on tenant_member.invited / tenant_member.removed', () => {
  it('tenant_member.invited removes the user’s actor and grant rows created 1 µs before since and keeps those created at since (cause member_invited)', async () => {
    // Arrange
    const a = await arena();
    const user = uuidv7();
    setMember(a, user, 'invited', SINCE);
    const [older, atSince] = [uuidv7(), uuidv7()];
    await addActor(a, older, a.devRoleId, { type: 'user', id: user });
    await addActor(a, atSince, a.devRoleId, { type: 'user', id: user });
    const oldGrant = await addGrant(a, 'user', user, 'worklog.add');
    const keptGrant = await addGrant(a, 'user', user, 'issue.delete');
    await stampActor(a, older, user, -1);
    await stampActor(a, atSince, user, 0);
    await stampGrant(oldGrant, -1);
    await stampGrant(keptGrant, 0);

    // Act
    await deliver(invited(a.tenantId, user));

    // Assert
    expect({ rows: await rowsOf(a, user), cleanups: await cleanupChanges(a.tenantId) }).toEqual({
      rows: { actors: [atSince], grants: [keptGrant] },
      cleanups: [
        {
          change: {
            kind: 'cleanup',
            cause: 'member_invited',
            removedActors: 1,
            removedGrants: 1,
            removedAssignments: 0,
          },
          invalidate: { userIds: [user], tenant: true },
        },
      ],
    });
  });

  it('re-invited user: leftover role actors from before the invite do not grant project.admin', async () => {
    // Arrange — Default şema: project.admin ← Administrators. Önceki üyelikten kalan ADM aktörü (removed event'i
    // işlenmeden yeniden davet); yeni üyelik SINCE'te başladı.
    const a = await arena();
    const user = uuidv7();
    const project = uuidv7();
    setMember(a, user, 'active', SINCE);
    await addActor(a, project, a.adminRoleId, { type: 'user', id: user });
    await stampActor(a, project, user, -1_000_000);
    const decide = h.withSettings({ l1: { ttlMs: 0 } });
    const canAdmin = () =>
      h.db.tenant(a.tenantId, (tx) =>
        decide.can(ctxOf(a, tx), { userId: user, kind: 'user' }, 'project.admin', {
          projectId: project,
        }),
      );
    expect(await canAdmin()).toBe(true); // ön koşul: kalıntı bugün yetki veriyor

    // Act
    await deliver(invited(a.tenantId, user));

    // Assert
    expect(await canAdmin()).toBe(false);
  });

  it('tenant_member.removed after the membership is gone removes every actor and grant row of the user', async () => {
    // Arrange
    const a = await arena();
    const user = uuidv7();
    await addActor(a, uuidv7(), a.devRoleId, { type: 'user', id: user });
    await addGrant(a, 'user', user, 'worklog.add');

    // Act
    await deliver(
      envelope(a.tenantId, IDENTITY_EVENTS.memberRemoved, { userId: user, removedBy: null }),
    );

    // Assert
    expect(await rowsOf(a, user)).toEqual({ actors: [], grants: [] });
  });

  it('tenant_member.removed processed after the user was re-invited keeps the rows of the new membership', async () => {
    // Arrange — removed event'i DLQ'da beklerken yeniden davet + yeni rol
    const a = await arena();
    const user = uuidv7();
    setMember(a, user, 'active', SINCE);
    const [oldProject, newProject] = [uuidv7(), uuidv7()];
    await addActor(a, oldProject, a.devRoleId, { type: 'user', id: user });
    await addActor(a, newProject, a.devRoleId, { type: 'user', id: user });
    await stampActor(a, oldProject, user, -60_000_000);
    await stampActor(a, newProject, user, 60_000_000);

    // Act
    await deliver(
      envelope(a.tenantId, IDENTITY_EVENTS.memberRemoved, { userId: user, removedBy: null }),
    );

    // Assert
    expect((await rowsOf(a, user)).actors).toEqual([newProject]);
  });

  it('delivering the same tenant_member.invited twice writes exactly 1 cleanup outbox row', async () => {
    // Arrange
    const a = await arena();
    const user = uuidv7();
    setMember(a, user, 'invited', SINCE);
    const project = uuidv7();
    await addActor(a, project, a.devRoleId, { type: 'user', id: user });
    await stampActor(a, project, user, -1);
    const event = invited(a.tenantId, user);

    // Act
    await deliver(event, 1);
    await deliver(event, 2);

    // Assert
    expect((await cleanupChanges(a.tenantId)).length).toBe(1);
  });

  it('tenant isolation: tenant A’s tenant_member.invited re-addressed to tenant B (B’s tx, no membership there) leaves A’s rows and writes nothing for B', async () => {
    // Arrange
    const a = await arena();
    const b = await arena();
    const user = uuidv7();
    const project = uuidv7();
    await addActor(a, project, a.devRoleId, { type: 'user', id: user });

    // Act
    await deliver(invited(b.tenantId, user));

    // Assert
    expect({
      aRows: (await rowsOf(a, user)).actors,
      bCleanups: await cleanupChanges(b.tenantId),
    }).toEqual({ aRows: [project], bCleanups: [] });
  });
});
