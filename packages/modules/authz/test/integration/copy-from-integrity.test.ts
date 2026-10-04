import { ValidationError, uuidv7 } from '@orbit/core';
import type { TenantTx } from '@orbit/db';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness } from './harness.js';

/**
 * A7b · S4 (real Postgres, orbit_app + RLS): `schemes.create({ copyFromSchemeId })` pins the source grants' role
 * grantees with `roles.existingIds(…, { lock: 'key_share' })`; a source grant to a role that no longer exists (an orphan
 * left by the pre-A7b BG-41/66 race) → 422 on `copyFromSchemeId` naming the role, and NOTHING is written — no scheme,
 * no grant, no outbox row (same tx). Today the orphan is copied. Group/user grantees go through the identity port
 * (fake here) → unit `copy-from-integrity.test.ts`.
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

describe('schemes.create copyFrom refuses a source grant whose project role is gone (S4)', () => {
  it('→ 422 on copyFromSchemeId naming the missing role; no scheme, grant or outbox row is written', async () => {
    // Arrange
    const tenantId = await h.createTenantRow();
    tenants.push(tenantId);
    const admin = uuidv7();
    h.identity.members.set(`${tenantId}:${admin}`, { status: 'active', isTenantAdmin: true });
    const cmd = (tx: TenantTx) => ({
      tx,
      tenantId,
      actor: { userId: admin, kind: 'user' as const },
    });
    const source = await h.db.tenant(tenantId, (tx) =>
      h.authz.schemes.create(cmd(tx), { name: 'Source' }),
    );
    await h.db.tenant(tenantId, (tx) =>
      h.authz.grants.add(cmd(tx), source.id, {
        permission: 'comment.add',
        granteeType: 'anyone_logged_in',
      }),
    );
    const goneRole = uuidv7();
    await h.db.tenant(tenantId, (tx) =>
      h.repo.grants.insert(
        { tx, tenantId },
        {
          id: uuidv7(),
          schemeId: source.id,
          permission: 'issue.delete',
          granteeType: 'project_role',
          granteeId: goneRole,
          condition: [],
          createdBy: null,
        },
      ),
    );
    const footprint = async () => {
      const [row] = await h.truth<Array<{ schemes: number; grants: number }>>`
        SELECT (SELECT count(*)::int FROM permission_schemes WHERE tenant_id = ${tenantId}) AS schemes,
               (SELECT count(*)::int FROM permission_grants WHERE tenant_id = ${tenantId}) AS grants`;
      return { ...row, outbox: (await h.outboxEvents(tenantId)).length };
    };
    const before = await footprint();

    // Act
    const error = await h.db
      .tenant(tenantId, (tx) =>
        h.authz.schemes.create(cmd(tx), { name: 'Copy', copyFromSchemeId: source.id }),
      )
      .then(
        () => null,
        (e: unknown) => e,
      );

    // Assert
    const issues = error instanceof ValidationError ? error.issues : [];
    expect({
      validation: error instanceof ValidationError,
      paths: issues.map((issue) => issue.path),
      namesRole: (issues[0]?.message.toLowerCase() ?? '').includes(goneRole),
      footprint: await footprint(),
    }).toEqual({
      validation: true,
      paths: ['copyFromSchemeId'],
      namesRole: true,
      footprint: before,
    });
  });
});
