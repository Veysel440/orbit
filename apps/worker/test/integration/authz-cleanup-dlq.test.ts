import {
  CACHE_INVALIDATOR_NAME,
  REFERENTIAL_CLEANUP_NAME,
  createRedisCacheStore,
  type IdentityReadPort,
} from '@orbit/authz';
import {
  buildTestAuthzConsumers,
  createFakeIdentityPort,
  createFakeIdentityState,
  createFakeProjectsPort,
  createFakeProjectsState,
  createTestAuthz,
} from '@orbit/authz/testing';
import { silentLogger, uuidv7, type EventEnvelope, type Logger } from '@orbit/core';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createConsumerRunner } from '../../src/events/consumer-runner.js';
import { createRetryPolicy } from '../../src/events/retry.js';
import { createHarness, processedCount, type Harness } from './harness.js';

/**
 * A6b · K4 (decision b) through the REAL worker path (Redis stream → consumer runner → `db.tenant` tx → authz
 * consumers → DLQ): a malformed `group.deleted` payload used to be WARN-logged and acked by
 * `authz.referential-cleanup` (cleanup silently lost). Now the consumer throws `ValidationError` → the runner retries
 * (`CONSUMER_MAX_ATTEMPTS` 5; backoff 0 here) → DLQ `handler_error`, while `authz.cache-invalidator` still processes the
 * same message (bumps the tenant gen). Plus: a legacy (pre-A6a) UPPER-case but valid `group.deleted` is processed by
 * both consumers and removes the group's lower-case rows.
 */
const SENTINEL = 'SENTINEL-PAYLOAD-VALUE';
const GROUP_DELETED = 'group.deleted';

interface LogEntry {
  level: 'debug' | 'info' | 'warn' | 'error';
  obj: Record<string, unknown>;
  msg?: string;
}

function capturingLogger(): Logger & { entries: LogEntry[] } {
  const entries: LogEntry[] = [];
  const push =
    (level: LogEntry['level']) =>
    (obj: object, msg?: string): void => {
      entries.push({ level, obj: obj as Record<string, unknown>, msg });
    };
  return {
    entries,
    debug: push('debug'),
    info: push('info'),
    warn: push('warn'),
    error: push('error'),
  };
}

describe('authz.referential-cleanup: malformed payload → retry → DLQ (K4, real Redis + Postgres)', () => {
  let h: Harness;
  const keyPrefix = `orbit-test:${uuidv7()}:authz`;
  const tenants: string[] = [];

  beforeAll(() => {
    h = createHarness();
  });
  beforeEach(() => h.reset());
  afterAll(async () => {
    for (const tenantId of tenants) {
      await h.truth.begin(async (sql) => {
        await sql`DELETE FROM project_permission_schemes WHERE tenant_id = ${tenantId}`;
        await sql`DELETE FROM permission_grants WHERE tenant_id = ${tenantId}`;
        await sql`DELETE FROM project_role_actors WHERE tenant_id = ${tenantId}`;
        await sql`DELETE FROM permission_schemes WHERE tenant_id = ${tenantId}`;
        await sql`DELETE FROM project_roles WHERE tenant_id = ${tenantId}`;
        await sql`DELETE FROM tenants WHERE id = ${tenantId}`;
      });
    }
    const keys = await h.redis.keys(`${keyPrefix}:*`);
    if (keys.length > 0) await h.redis.del(...keys);
    await h.close();
  });

  /**
   * Both authz consumers exactly as the worker wires them (Drizzle repo + outbox publisher + identity read port — A7b:
   * `group_deleted` asks identity whether the group is really gone), 5 attempts, no backoff. Default identity: empty fake
   * (malformed payloads fail parsing before any port call).
   */
  const runner = (
    log: Logger,
    identity: IdentityReadPort = createFakeIdentityPort(createFakeIdentityState()),
  ) =>
    createConsumerRunner({
      db: h.db,
      stream: h.stream,
      clock: h.clock,
      log,
      consumers: buildTestAuthzConsumers({
        cache: createRedisCacheStore(h.redis),
        clock: h.clock,
        log,
        keyPrefix,
        identity,
      }),
      retry: createRetryPolicy(5, () => 0),
      consumerId: 'authz-cleanup-dlq-test',
      blockMs: 100,
      autoclaimMinIdleMs: 0,
    });

  const groupDeleted = (tenantId: string, payload: unknown): EventEnvelope => ({
    eventId: uuidv7(),
    tenantId,
    aggregateType: 'group',
    aggregateId: uuidv7(),
    eventType: GROUP_DELETED,
    schemaVersion: 1,
    payload,
    actorId: null,
    requestId: null,
    occurredAt: h.clock.now().toISOString(),
  });

  /** Valid envelope, malformed payload (groupId is not a uuid; the value is the sentinel). */
  const malformed = (tenantId: string) =>
    groupDeleted(tenantId, { groupId: SENTINEL, name: SENTINEL, memberIds: [], bulk: false });

  const outcomesByConsumer = async (log: Logger, identity?: IdentityReadPort) =>
    Object.fromEntries((await runner(log, identity).drain()).map((r) => [r.consumer, r.outcomes]));

  it('malformed group.deleted: cleanup is dead-lettered after 5 attempts (handler_error, VALIDATION, no payload value) while the invalidator processes it', async () => {
    // Arrange
    const tenantId = uuidv7();
    const [streamId] = await h.stream.add([malformed(tenantId)]);

    // Act
    const outcomes = await outcomesByConsumer(silentLogger);

    // Assert
    expect(outcomes).toEqual({
      [CACHE_INVALIDATOR_NAME]: ['processed'],
      [REFERENTIAL_CLEANUP_NAME]: ['dead-lettered'],
    });
    const letters = (await h.stream.deadLetters()).map((l) => l.fields);
    expect(letters).toHaveLength(1);
    expect(letters[0]).toMatchObject({
      consumer: REFERENTIAL_CLEANUP_NAME,
      reason: 'handler_error',
      attempts: '5',
      streamId,
      error: expect.stringMatching(/^VALIDATION/),
    });
    expect(letters[0]?.['error']).not.toContain(SENTINEL);
  });

  it('malformed group.deleted: the cleanup consumer writes one ERROR log per attempt (1..5, code VALIDATION) and no log line carries the payload value', async () => {
    // Arrange
    const tenantId = uuidv7();
    const event = malformed(tenantId);
    await h.stream.add([event]);
    const log = capturingLogger();

    // Act
    await runner(log).drain();

    // Assert
    const consumerErrors = log.entries.filter(
      (e) => e.level === 'error' && e.obj['code'] === 'VALIDATION',
    );
    expect(
      consumerErrors.map((e) => ({
        eventId: e.obj['eventId'],
        eventType: e.obj['eventType'],
        tenantId: e.obj['tenantId'],
        attempt: e.obj['attempt'],
      })),
    ).toEqual(
      [1, 2, 3, 4, 5].map((attempt) => ({
        eventId: event.eventId,
        eventType: GROUP_DELETED,
        tenantId,
        attempt,
      })),
    );
    expect(JSON.stringify(log.entries)).not.toContain(SENTINEL);
  });

  it('malformed group.deleted: not marked processed for the cleanup consumer (replayable from the DLQ), marked for the invalidator', async () => {
    // Arrange
    const event = malformed(uuidv7());
    await h.stream.add([event]);

    // Act
    await runner(silentLogger).drain();

    // Assert
    expect({
      cleanup: await processedCount(h.truth, REFERENTIAL_CLEANUP_NAME, event.eventId),
      invalidator: await processedCount(h.truth, CACHE_INVALIDATOR_NAME, event.eventId),
    }).toEqual({ cleanup: 0, invalidator: 1 });
  });

  it('legacy UPPER-case valid group.deleted: both consumers process it and the group’s lower-case actor + grant rows are gone', async () => {
    // Arrange: tenant with a group as VWR actor on a project and a group grantee grant (seeded by authz commands)
    const tenantId = uuidv7();
    const admin = uuidv7();
    const member = uuidv7();
    const groupId = uuidv7();
    const projectId = uuidv7();
    tenants.push(tenantId);
    await h.truth`INSERT INTO tenants (id, slug, name) VALUES (${tenantId}, ${`c${tenantId.slice(-12)}`}, 'C')`;
    const identity = createFakeIdentityState();
    identity.members.set(`${tenantId}:${admin}`, { status: 'active', isTenantAdmin: true });
    identity.members.set(`${tenantId}:${member}`, { status: 'active', isTenantAdmin: false });
    identity.groups.set(`${tenantId}:${groupId}`, new Set([member]));
    const projects = createFakeProjectsState();
    projects.projects.set(`${tenantId}:${projectId}`, {
      id: projectId,
      key: 'C1',
      leadId: null,
      archived: false,
    });
    const { authz } = createTestAuthz({
      clock: h.clock,
      log: silentLogger,
      cache: createRedisCacheStore(h.redis),
      identity: createFakeIdentityPort(identity),
      projects: createFakeProjectsPort(projects),
      options: { keyPrefix, cacheWarnIntervalMs: 0 },
    });
    await h.db.tenant(tenantId, async (tx) => {
      const ctx = { tx, tenantId, actor: { userId: admin, kind: 'user' as const } };
      const provisioned = await authz.provisionTenantDefaults(tx, { tenantId, actorId: admin });
      await authz.projectAuthz.setRoleActors(ctx, projectId, provisioned.roleIds.viewer, {
        actors: [{ type: 'group', id: groupId }],
      });
      await authz.grants.add(ctx, provisioned.defaultSchemeId, {
        permission: 'sprint.manage',
        granteeType: 'group',
        granteeId: groupId,
      });
    });
    // the group is really gone on the identity side (BG-67: cleanup asks the identity port before deleting)
    identity.groups.delete(`${tenantId}:${groupId}`);
    await h.stream.add([
      groupDeleted(tenantId, {
        groupId: groupId.toUpperCase(),
        name: 'qa',
        memberIds: [member.toUpperCase()],
        bulk: false,
      }),
    ]);

    // Act
    const outcomes = await outcomesByConsumer(silentLogger, createFakeIdentityPort(identity));

    // Assert
    expect(outcomes).toEqual({
      [CACHE_INVALIDATOR_NAME]: ['processed'],
      [REFERENTIAL_CLEANUP_NAME]: ['processed'],
    });
    const [rows] = await h.truth<[{ actors: number; grants: number }]>`
      SELECT (SELECT count(*)::int FROM project_role_actors
                WHERE tenant_id = ${tenantId} AND actor_type = 'group' AND actor_id = ${groupId}) AS actors,
             (SELECT count(*)::int FROM permission_grants
                WHERE tenant_id = ${tenantId} AND grantee_type = 'group' AND grantee_id = ${groupId}) AS grants`;
    expect(rows).toEqual({ actors: 0, grants: 0 });
    const cleanupEvents = await h.truth<{ payload: unknown }[]>`
      SELECT payload FROM outbox_events
       WHERE tenant_id = ${tenantId} AND payload->'change'->>'kind' = 'cleanup'`;
    expect(cleanupEvents.map((e) => e.payload)).toEqual([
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
    ]);
  });
});
