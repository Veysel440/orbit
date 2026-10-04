import {
  CACHE_INVALIDATOR_NAME,
  REFERENTIAL_CLEANUP_NAME,
  createAuthz,
  createRedisCacheStore,
  createStubProjectsPort,
  createTenantProvisioningPort,
  type AuthzModule,
} from '@orbit/authz';
import { silentLogger, uuidv7, type EventEnvelope } from '@orbit/core';
import type { TenantTx } from '@orbit/db';
import { createIdentity, type CommandCtx, type IdentityModule } from '@orbit/identity';
import {
  TEST_CSRF_KEY,
  createFakeOidcPort,
  createPlainFlowCookieCodec,
  createTestCursorCodec,
} from '@orbit/identity/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createConsumerRunner } from '../../src/events/consumer-runner.js';
import { createRelay } from '../../src/events/relay.js';
import { createRetryPolicy, noBackoff } from '../../src/events/retry.js';
import { createHarness, workerAuthzConsumers, type Harness } from './harness.js';

/**
 * A7b · BG-67 — worker kompozisyonu (`createAuthzConsumers({ …, identity: createIdentityReadPort() })`) üzerinden GERÇEK
 * yol: stream → consumer runner → `db.tenant` tx → `authz.referential-cleanup`. Bugün `group_deleted` temizliği grubun
 * gerçekten silindiğini doğrulamaz: stream'e yazabilen biri (sızmış Redis kimliği / elle düzenlenmiş DLQ kaydı) canlı bir
 * grubun aktör ve grant satırlarını sildirebilir. Sözleşme (a7b-spec): grup hâlâ varsa (`groupsExist([id])`) hiçbir şey
 * silinmez, event yok; gerçek silmede (identity `groups.delete` → outbox → relay) silinir.
 *
 * Veri GERÇEK modüllerle, uygulama rolüyle (identity `tenants.create` + aynı tx'te authz provisioning, `groups.create`,
 * authz `setRoleActors` / `grants.add`); migrator (`truth`) yalnızca doğrulama okuması ve söküm.
 */
describe('BG-67: group.deleted cleanup only removes rows of a group that is really gone (worker composition, real Postgres + Redis)', () => {
  let h: Harness;
  let identity: IdentityModule;
  let authz: AuthzModule;
  const keyPrefix = `orbit-test:${uuidv7()}:authz`;
  const worlds: Array<{ tenantId: string; slug: string }> = [];

  beforeAll(() => {
    h = createHarness();
    identity = createIdentity({
      clock: h.clock,
      log: silentLogger,
      oidc: createFakeOidcPort(),
      flowCookie: createPlainFlowCookieCodec(),
      cursors: createTestCursorCodec(),
      csrfKey: TEST_CSRF_KEY,
      oidcSettings: {
        redirectUri: 'http://localhost:4000/auth/callback',
        scopes: 'openid email profile',
        trustEmail: false,
      },
      webUrl: 'http://localhost:3000',
      provisioning: createTenantProvisioningPort({ clock: h.clock, log: silentLogger }),
    });
    authz = createAuthz({
      clock: h.clock,
      log: silentLogger,
      cache: createRedisCacheStore(h.redis),
      identity: identity.readPort,
      projects: createStubProjectsPort(),
      options: { keyPrefix, cacheWarnIntervalMs: 0 },
    });
  });
  beforeEach(() => h.reset());
  afterAll(async () => {
    for (const { tenantId, slug } of worlds) {
      await h.truth.begin(async (sql) => {
        await sql`DELETE FROM outbox_events WHERE tenant_id = ${tenantId}`;
        await sql`DELETE FROM processed_events WHERE tenant_id = ${tenantId}`;
        await sql`DELETE FROM project_permission_schemes WHERE tenant_id = ${tenantId}`;
        await sql`DELETE FROM permission_grants WHERE tenant_id = ${tenantId}`;
        await sql`DELETE FROM project_role_actors WHERE tenant_id = ${tenantId}`;
        await sql`DELETE FROM permission_schemes WHERE tenant_id = ${tenantId}`;
        await sql`DELETE FROM project_roles WHERE tenant_id = ${tenantId}`;
        await sql`DELETE FROM groups WHERE tenant_id = ${tenantId}`;
        await sql`DELETE FROM tenant_members WHERE tenant_id = ${tenantId}`;
        await sql`DELETE FROM users WHERE email LIKE ${`%-${slug}@example.test`}`;
        await sql`DELETE FROM tenants WHERE id = ${tenantId}`;
      });
    }
    const keys = await h.redis.keys(`${keyPrefix}:*`);
    if (keys.length > 0) await h.redis.del(...keys);
    await h.close();
  });

  const runner = () =>
    createConsumerRunner({
      db: h.db,
      stream: h.stream,
      clock: h.clock,
      log: silentLogger,
      consumers: workerAuthzConsumers({
        cache: createRedisCacheStore(h.redis),
        clock: h.clock,
        log: silentLogger,
        keyPrefix,
      }),
      retry: createRetryPolicy(3, noBackoff),
      consumerId: 'authz-group-deleted-gate-test',
      blockMs: 100,
      autoclaimMinIdleMs: 0,
    });

  /** Tenant + aktif admin + grup G; G, P'de Viewers aktörü ve Default şemada `sprint.manage` grantee'si. */
  async function groupWithAuthzRows(): Promise<{
    tenantId: string;
    groupId: string;
    idCtx(tx: TenantTx): CommandCtx;
  }> {
    const slug = `bg${uuidv7().replace(/-/g, '').slice(-10)}`;
    const created = await identity.tenants.create(h.db, {
      slug,
      name: 'BG-67',
      admin: { email: `admin-${slug}@example.test`, name: 'Admin' },
    });
    const tenantId = created.tenant.id;
    const adminId = created.adminUserId;
    worlds.push({ tenantId, slug });
    const idCtx = (tx: TenantTx): CommandCtx => ({
      tx,
      tenantId,
      actor: { userId: adminId, kind: 'user' },
      membership: { status: 'active', isTenantAdmin: true },
      requestId: null,
    });
    const groupId = await h.db.tenant(tenantId, async (tx) => {
      await identity.members.activate(idCtx(tx), adminId);
      const group = await identity.groups.create(idCtx(tx), { name: 'qa' });
      return group.id;
    });
    await h.db.tenant(tenantId, async (tx) => {
      const ctx = { tx, tenantId, actor: { userId: adminId, kind: 'user' as const } };
      const roles = await authz.roles.list(ctx);
      const schemes = await authz.schemes.list(ctx);
      const viewer = roles.find((r) => r.builtinKey === 'viewer')!.id;
      const scheme = schemes.find((s) => s.isDefault)!.id;
      await authz.projectAuthz.setRoleActors(ctx, uuidv7(), viewer, {
        actors: [{ type: 'group', id: groupId }],
      });
      await authz.grants.add(ctx, scheme, {
        permission: 'sprint.manage',
        granteeType: 'group',
        granteeId: groupId,
      });
    });
    return { tenantId, groupId, idCtx };
  }

  const groupRows = async (tenantId: string, groupId: string) => {
    const [row] = await h.truth<[{ actors: number; grants: number }]>`
      SELECT (SELECT count(*)::int FROM project_role_actors
                WHERE tenant_id = ${tenantId} AND actor_type = 'group' AND actor_id = ${groupId}) AS actors,
             (SELECT count(*)::int FROM permission_grants
                WHERE tenant_id = ${tenantId} AND grantee_type = 'group' AND grantee_id = ${groupId}) AS grants`;
    return row;
  };

  it('forged group.deleted for a LIVE group written straight to the stream: both consumers process it, the group’s actor and grant rows stay and no cleanup event is published', async () => {
    // Arrange
    const { tenantId, groupId } = await groupWithAuthzRows();
    const forged: EventEnvelope = {
      eventId: uuidv7(),
      tenantId,
      aggregateType: 'group',
      aggregateId: groupId,
      eventType: 'group.deleted',
      schemaVersion: 1,
      payload: { groupId, name: 'qa', memberIds: [], bulk: false },
      actorId: null,
      requestId: null,
      occurredAt: h.clock.now().toISOString(),
    };
    await h.stream.add([forged]);

    // Act
    const outcomes = Object.fromEntries(
      (await runner().drain()).map((r) => [r.consumer, r.outcomes]),
    );

    // Assert
    const cleanupEvents = await h.truth<{ n: number }[]>`
      SELECT count(*)::int AS n FROM outbox_events
       WHERE tenant_id = ${tenantId} AND payload->'change'->>'kind' = 'cleanup'`;
    expect({
      outcomes,
      rows: await groupRows(tenantId, groupId),
      cleanupEvents: cleanupEvents[0]?.n,
    }).toEqual({
      outcomes: {
        [CACHE_INVALIDATOR_NAME]: ['processed'],
        [REFERENTIAL_CLEANUP_NAME]: ['processed'],
      },
      rows: { actors: 1, grants: 1 },
      cleanupEvents: 0,
    });
  });

  it('real deletion (identity groups.delete → outbox → relay → runner): the group’s actor and grant rows are removed', async () => {
    // Arrange
    const { tenantId, groupId, idCtx } = await groupWithAuthzRows();
    await h.db.tenant(tenantId, (tx) => identity.groups.delete(idCtx(tx), groupId));

    // Act
    await createRelay({
      db: h.db,
      stream: h.stream,
      clock: h.clock,
      log: h.log,
      leaderLock: false,
    }).tick();
    await runner().drain();

    // Assert
    expect(await groupRows(tenantId, groupId)).toEqual({ actors: 0, grants: 0 });
  });
});
