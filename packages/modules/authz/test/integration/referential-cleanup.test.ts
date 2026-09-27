import { uuidv7, type EventEnvelope } from '@orbit/core';
import { AUTHZ_EVENTS } from '@orbit/contracts';
import type { TenantTx } from '@orbit/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { REFERENTIAL_CLEANUP_NAME } from '../../src/index.js';
import { createHarness, type Harness } from './harness.js';

/**
 * A6b · BG-41 (real Postgres, orbit_app + RLS): `roles.delete` removes the role's `project_role` grants in its own tx
 * (`roles.commands.ts:118-132`), but a `grants.add/replace` that commits AFTER the delete leaves an orphan grant —
 * `grantee_id` is polymorphic (no FK, 0003_authz.sql:74). Deterministic simulation of the race: delete the role with the
 * command → insert a `project_role` grant to the same role id through the repository (the racing commit) → hand the
 * role's own `authz.changed{role.deleted}` outbox envelope to `authz.referential-cleanup` in the tenant tx.
 * Every test uses its own tenant; teardown removes the tenants' authz rows (outbox rows stay — harness note).
 */
let h: Harness;
const tenants: string[] = [];

beforeAll(async () => {
  h = await createHarness();
});

afterAll(async () => {
  for (const tenantId of tenants) await h.deleteTenant(tenantId);
  await h.close();
});

interface Orphan {
  tenantId: string;
  roleId: string;
  roleDeleted: EventEnvelope;
}

async function newTenant(): Promise<string> {
  const tenantId = await h.createTenantRow();
  tenants.push(tenantId);
  return tenantId;
}

/** Tenant + defaults → custom role created and deleted by command → racing grant to the deleted role id. */
async function orphanAfterRoleDelete(): Promise<Orphan> {
  const tenantId = await newTenant();
  const admin = uuidv7();
  h.identity.members.set(`${tenantId}:${admin}`, { status: 'active', isTenantAdmin: true });
  const provisioned = await h.db.tenant(tenantId, (tx) =>
    h.authz.provisionTenantDefaults(tx, { tenantId, actorId: admin }),
  );
  const cmd = (tx: TenantTx) => ({
    tx,
    tenantId,
    actor: { userId: admin, kind: 'user' as const },
    requestId: 'bg-41',
  });
  const role = await h.db.tenant(tenantId, (tx) =>
    h.authz.roles.create(cmd(tx), { name: 'QA Leads' }),
  );
  await h.db.tenant(tenantId, (tx) => h.authz.roles.delete(cmd(tx), role.id));
  // the racing grants.add commit: after the delete, same role id, no FK on grantee_id → succeeds
  await h.db.tenant(tenantId, (tx) =>
    h.repo.grants.insert(
      { tx, tenantId },
      {
        id: uuidv7(),
        schemeId: provisioned.defaultSchemeId,
        permission: 'issue.delete',
        granteeType: 'project_role',
        granteeId: role.id,
        condition: [],
        createdAt: h.clock.now(),
        createdBy: null,
      },
    ),
  );
  const roleDeleted = (await h.outboxEvents(tenantId)).find(
    (e) =>
      e.eventType === AUTHZ_EVENTS.changed &&
      (e.payload as { change: { kind: string } }).change.kind === 'role.deleted',
  );
  if (!roleDeleted) throw new Error('roles.delete wrote no role.deleted outbox row');
  return { tenantId, roleId: role.id, roleDeleted };
}

function cleanupConsumer() {
  const consumer = h.consumers.find((c) => c.name === REFERENTIAL_CLEANUP_NAME);
  if (!consumer) throw new Error(`${REFERENTIAL_CLEANUP_NAME} is not built`);
  return consumer;
}

/** Runs the consumer the way the worker runner does: in the event tenant's `db.tenant` tx (orbit_app, RLS). */
function deliver(event: EventEnvelope, attempt = 1): Promise<void> {
  return h.db.tenant(event.tenantId, (tx) =>
    cleanupConsumer().handle(event, { tx, log: h.log, clock: h.clock, attempt }),
  );
}

/** Truth (migrator) — verification only. */
async function grantCounts(tenantId: string, roleId: string) {
  const [row] = await h.truth<[{ role: number; total: number }]>`
    SELECT count(*) FILTER (WHERE grantee_type = 'project_role' AND grantee_id = ${roleId})::int AS role,
           count(*)::int AS total
      FROM permission_grants WHERE tenant_id = ${tenantId}`;
  return row;
}

describe('BG-41: orphan project_role grant after roles.delete ↔ grants.add race (real Postgres)', () => {
  it('the role.deleted cleanup removes exactly the orphan grant and writes 1 authz.changed{cleanup, role_deleted} in the same tenant tx', async () => {
    // Arrange
    const { tenantId, roleId, roleDeleted } = await orphanAfterRoleDelete();
    const before = await grantCounts(tenantId, roleId);
    expect(before.role).toBe(1); // the race leftover exists
    const outboxBefore = (await h.outboxEvents(tenantId)).length;

    // Act
    await deliver(roleDeleted);

    // Assert
    expect(await grantCounts(tenantId, roleId)).toEqual({ role: 0, total: before.total - 1 });
    expect((await h.outboxEvents(tenantId)).slice(outboxBefore)).toEqual([
      {
        eventId: expect.any(String),
        tenantId,
        aggregateType: 'tenant_authz',
        aggregateId: tenantId,
        eventType: AUTHZ_EVENTS.changed,
        schemaVersion: 1,
        payload: {
          change: {
            kind: 'cleanup',
            cause: 'role_deleted',
            removedActors: 0,
            removedGrants: 1,
            removedAssignments: 0,
          },
          invalidate: {},
        },
        actorId: null,
        requestId: null,
        occurredAt: h.clock.now().toISOString(),
      },
    ]);
  });

  it('delivering the same role.deleted twice writes exactly 1 cleanup outbox row (redelivery removes nothing)', async () => {
    // Arrange
    const { tenantId, roleDeleted } = await orphanAfterRoleDelete();
    const outboxBefore = (await h.outboxEvents(tenantId)).length;

    // Act
    await deliver(roleDeleted, 1);
    await deliver(roleDeleted, 2);

    // Assert
    const kinds = (await h.outboxEvents(tenantId))
      .slice(outboxBefore)
      .map((e) => (e.payload as { change: { kind: string; cause?: string } }).change);
    expect(kinds).toEqual([
      {
        kind: 'cleanup',
        cause: 'role_deleted',
        removedActors: 0,
        removedGrants: 1,
        removedAssignments: 0,
      },
    ]);
  });

  it('tenant isolation: the role.deleted re-addressed to tenant B (B’s tx) leaves tenant A’s orphan grant (RLS) and writes nothing for B', async () => {
    // Arrange
    const a = await orphanAfterRoleDelete();
    const b = await newTenant();
    const forB: EventEnvelope = { ...a.roleDeleted, eventId: uuidv7(), tenantId: b };

    // Act
    await deliver(forB);

    // Assert
    expect({
      aOrphan: (await grantCounts(a.tenantId, a.roleId)).role,
      bOutbox: (await h.outboxEvents(b)).length,
    }).toEqual({ aOrphan: 1, bOutbox: 0 });
  });
});
