import { FixedClock, silentLogger, uuidv7, type EventEnvelope } from '@orbit/core';
import { AUTHZ_EVENTS, IDENTITY_EVENTS, type AuthzChange } from '@orbit/contracts';
import { describe, expect, it } from 'vitest';

import {
  PROJECT_EVENTS,
  cacheKeys,
  createMemoryCacheStore,
  genTargetKey,
  gensForEvent,
  gensForInvalidate,
} from '../../../src/index.js';
import {
  buildTestAuthzConsumers,
  createInMemoryAuthzRepository,
  createInMemoryAuthzStore,
  createInMemoryOutbox,
  fakeTx,
} from '../../../src/testing/index.js';
import { createHarness, recordingCache, type CacheCall } from '../helpers.js';

const u1 = uuidv7();
const u2 = uuidv7();
const p1 = uuidv7();

const keysOf = (targets: ReturnType<typeof gensForEvent>) => targets.map(genTargetKey).sort();

describe('invalidation mapping (plan §7.5 table)', () => {
  it('invalidate block → gen targets', () => {
    expect(keysOf(gensForInvalidate({}))).toEqual([]);
    expect(keysOf(gensForInvalidate({ tenant: true }))).toEqual(['t']);
    expect(keysOf(gensForInvalidate({ userIds: [u1, u2, u1] }))).toEqual(
      [`u:${u1}`, `u:${u2}`].sort(),
    );
    expect(keysOf(gensForInvalidate({ projectIds: [p1], browse: true }))).toEqual(['b', `p:${p1}`]);
  });

  it('identity events', () => {
    expect(
      keysOf(gensForEvent(IDENTITY_EVENTS.memberUpdated, { userId: u1, status: 'suspended' })),
    ).toEqual([`u:${u1}`]);
    expect(keysOf(gensForEvent(IDENTITY_EVENTS.memberRemoved, { userId: u1 }))).toEqual([
      `u:${u1}`,
    ]);
    expect(
      keysOf(
        gensForEvent(IDENTITY_EVENTS.groupMembersChanged, {
          groupId: p1,
          added: [u1],
          removed: [u2],
          bulk: false,
        }),
      ),
    ).toEqual([`u:${u1}`, `u:${u2}`].sort());
    expect(
      keysOf(
        gensForEvent(IDENTITY_EVENTS.groupMembersChanged, {
          groupId: p1,
          added: [],
          removed: [],
          bulk: true,
        }),
      ),
    ).toEqual(['t']);
    expect(
      keysOf(
        gensForEvent(IDENTITY_EVENTS.groupDeleted, {
          groupId: p1,
          name: 'qa',
          memberIds: [u1],
          bulk: false,
        }),
      ),
    ).toEqual([`u:${u1}`]);
    expect(
      keysOf(
        gensForEvent(IDENTITY_EVENTS.groupDeleted, {
          groupId: p1,
          name: 'qa',
          memberIds: [],
          bulk: true,
        }),
      ),
    ).toEqual(['t']);
    expect(
      keysOf(
        gensForEvent(IDENTITY_EVENTS.groupDeleted, {
          groupId: p1,
          name: 'qa',
          memberIds: [],
          bulk: false,
        }),
      ),
    ).toEqual(['t']);
  });

  it('project events (planned M1 shapes)', () => {
    expect(
      keysOf(
        gensForEvent(PROJECT_EVENTS.updated, {
          projectId: p1,
          changes: [{ field: 'name', from: 'a', to: 'b' }],
        }),
      ),
    ).toEqual([]);
    expect(
      keysOf(
        gensForEvent(PROJECT_EVENTS.updated, {
          projectId: p1,
          changes: [{ field: 'lead', from: u1, to: u2 }],
        }),
      ),
    ).toEqual(['b', `p:${p1}`, `u:${u1}`, `u:${u2}`].sort());
    expect(
      keysOf(
        gensForEvent(PROJECT_EVENTS.updated, {
          projectId: p1,
          changes: [{ field: 'lead', from: null, to: u2 }],
        }),
      ),
    ).toEqual(['b', `p:${p1}`, `u:${u2}`].sort());
    expect(keysOf(gensForEvent(PROJECT_EVENTS.deleted, { projectId: p1 }))).toEqual([
      'b',
      `p:${p1}`,
    ]);
  });

  it('unknown event / malformed payload → no targets (no throw); malformed authz.changed → tenant gen (safe side)', () => {
    expect(gensForEvent('issue.updated', {})).toEqual([]);
    expect(gensForEvent(IDENTITY_EVENTS.memberUpdated, { nope: 1 })).toEqual([]);
    // kendi event'imiz şemaya uymuyorsa bayat yetki servis etmektense tenant gen'i yenilenir (security review L3)
    expect(gensForEvent(AUTHZ_EVENTS.changed, { change: { kind: 'bogus' } })).toEqual([
      { kind: 't' },
    ]);
  });

  it('invariant: every change kind bumps ≥ 1 gen carried by each affected entry (eff {t,u,p}, browse {t,u,b})', () => {
    const grant = {
      id: uuidv7(),
      schemeId: p1,
      permission: 'issue.edit' as const,
      granteeType: 'user' as const,
      granteeId: u1,
      condition: [],
      createdAt: 'x',
    };
    const cases: Array<{
      change: AuthzChange;
      invalidate: Parameters<typeof gensForInvalidate>[0];
      affectsEff: boolean;
      affectsBrowse: boolean;
    }> = [
      {
        change: { kind: 'role.created', roleId: p1, name: 'x', builtinKey: null },
        invalidate: {},
        affectsEff: false,
        affectsBrowse: false,
      },
      {
        change: { kind: 'role.deleted', roleId: p1, name: 'x', builtinKey: null },
        invalidate: { tenant: true },
        affectsEff: true,
        affectsBrowse: true,
      },
      {
        change: {
          kind: 'role_actors.replaced',
          projectId: p1,
          roleId: p1,
          added: [{ type: 'user', id: u1 }],
          removed: [],
        },
        invalidate: { projectIds: [p1], browse: true, userIds: [u1] },
        affectsEff: true,
        affectsBrowse: true,
      },
      {
        change: { kind: 'grant.added', schemeId: p1, grant },
        invalidate: { tenant: true },
        affectsEff: true,
        affectsBrowse: true,
      },
      {
        change: { kind: 'scheme.default_changed', schemeId: p1, previousSchemeId: p1 },
        invalidate: { tenant: true },
        affectsEff: true,
        affectsBrowse: true,
      },
      {
        change: {
          kind: 'project_scheme.assigned',
          projectId: p1,
          schemeId: null,
          previousSchemeId: p1,
        },
        invalidate: { projectIds: [p1], browse: true },
        affectsEff: true,
        affectsBrowse: true,
      },
      {
        change: { kind: 'project.initialized', projectId: p1, schemeId: p1, adminUserIds: [u1] },
        invalidate: { projectIds: [p1], browse: true, userIds: [u1] },
        affectsEff: true,
        affectsBrowse: true,
      },
      {
        change: { kind: 'tenant.provisioned', roleIds: [p1], defaultSchemeId: p1 },
        invalidate: {},
        affectsEff: false,
        affectsBrowse: false,
      },
    ];
    for (const c of cases) {
      const targets = keysOf(
        gensForEvent(AUTHZ_EVENTS.changed, { change: c.change, invalidate: c.invalidate }),
      );
      const effCovered = targets.some((k) => k === 't' || k.startsWith('u:') || k.startsWith('p:'));
      const browseCovered = targets.some((k) => k === 't' || k.startsWith('u:') || k === 'b');
      expect(effCovered, `${c.change.kind} eff`).toBe(c.affectsEff);
      expect(browseCovered, `${c.change.kind} browse`).toBe(c.affectsBrowse);
    }
  });
});

function envelope(tenantId: string, eventType: string, payload: unknown): EventEnvelope {
  return {
    eventId: uuidv7(),
    tenantId,
    aggregateType: 'x',
    aggregateId: uuidv7(),
    eventType,
    schemaVersion: 1,
    payload,
    actorId: null,
    requestId: null,
    occurredAt: new Date().toISOString(),
  };
}

describe('consumers', () => {
  it('cache-invalidator bumps exactly the mapped gen keys; missing keys are created', async () => {
    const clock = new FixedClock();
    const cache = createMemoryCacheStore(clock);
    const [invalidator] = buildTestAuthzConsumers({
      cache,
      clock,
      log: silentLogger,
      keyPrefix: 'test:authz',
      repo: createInMemoryAuthzRepository({
        roles: new Map(),
        schemes: new Map(),
        grants: new Map(),
        actors: [],
        assignments: new Map(),
        calls: { loadRules: 0 },
      }),
      outbox: createInMemoryOutbox({ clock }).port,
    });
    const tenantId = uuidv7();
    const keys = cacheKeys('test:authz');
    await cache.set(keys.genTenant(tenantId), 'old-t', 60);
    await cache.set(keys.genProject(tenantId, p1), 'old-p', 60);
    const ctx = { tx: fakeTx(tenantId), log: silentLogger, clock, attempt: 1 };

    await invalidator!.handle(
      envelope(tenantId, AUTHZ_EVENTS.changed, {
        change: {
          kind: 'project_scheme.assigned',
          projectId: p1,
          schemeId: null,
          previousSchemeId: p1,
        },
        invalidate: { projectIds: [p1], browse: true },
      }),
      ctx,
    );
    expect(cache.get(keys.genTenant(tenantId))).toBe('old-t'); // dokunulmadı
    expect(cache.get(keys.genProject(tenantId, p1))).not.toBe('old-p');
    expect(cache.get(keys.genBrowse(tenantId))).not.toBeNull();

    await invalidator!.handle(
      envelope(tenantId, IDENTITY_EVENTS.memberUpdated, {
        userId: u1,
        status: 'suspended',
        isTenantAdmin: false,
        previous: { status: 'active', isTenantAdmin: false },
      }),
      ctx,
    );
    expect(cache.get(keys.genUser(tenantId, u1))).not.toBeNull();
    expect(invalidator!.name).toBe('authz.cache-invalidator');
    expect(invalidator!.eventTypes).toContain(IDENTITY_EVENTS.groupDeleted);
  });

  it('cache-invalidator bumps gens with the 24 h default TTL when genTtlSec is not given (K-19 · BL-93)', async () => {
    // Arrange
    const clock = new FixedClock();
    const calls: CacheCall[] = [];
    const cache = recordingCache(createMemoryCacheStore(clock), [], calls);
    const [invalidator] = buildTestAuthzConsumers({
      cache,
      clock,
      log: silentLogger,
      keyPrefix: 'test:authz',
      repo: createInMemoryAuthzRepository(createInMemoryAuthzStore()),
      outbox: createInMemoryOutbox({ clock }).port,
    });
    const tenantId = uuidv7();

    // Act
    await invalidator!.handle(
      envelope(tenantId, AUTHZ_EVENTS.changed, {
        change: {
          kind: 'project_scheme.assigned',
          projectId: p1,
          schemeId: null,
          previousSchemeId: p1,
        },
        invalidate: { projectIds: [p1], browse: true, userIds: [u1] },
      }),
      { tx: fakeTx(tenantId), log: silentLogger, clock, attempt: 1 },
    );

    // Assert
    const bumps = calls
      .filter((call) => call.op === 'setMany')
      .flatMap((call) => call.entries ?? []);
    expect(bumps).toHaveLength(3);
    expect(bumps.map((entry) => entry.ttlSec)).toEqual([86_400, 86_400, 86_400]);
  });

  it('cache-invalidator bumps the lower-case gen keys for UPPER-case project/user targets (BL-187: case variants share one key)', async () => {
    // Arrange
    const clock = new FixedClock();
    const calls: CacheCall[] = [];
    const cache = recordingCache(createMemoryCacheStore(clock), [], calls);
    const [invalidator] = buildTestAuthzConsumers({
      cache,
      clock,
      log: silentLogger,
      keyPrefix: 'test:authz',
      repo: createInMemoryAuthzRepository(createInMemoryAuthzStore()),
      outbox: createInMemoryOutbox({ clock }).port,
    });
    const tenantId = uuidv7();
    const project = '0199aaaa-bbbb-7ccc-addd-eeeeffffaaaa';
    const user = '0199fedc-ba98-7fed-bcba-fedcba987654';

    // Act
    await invalidator!.handle(
      envelope(tenantId, AUTHZ_EVENTS.changed, {
        change: {
          kind: 'project_scheme.assigned',
          projectId: project.toUpperCase(),
          schemeId: null,
          previousSchemeId: p1,
        },
        invalidate: { projectIds: [project.toUpperCase()], userIds: [user.toUpperCase()] },
      }),
      { tx: fakeTx(tenantId), log: silentLogger, clock, attempt: 1 },
    );

    // Assert
    const bumped = calls
      .filter((call) => call.op === 'setMany')
      .flatMap((call) => call.entries ?? [])
      .map((entry) => entry.key)
      .sort();
    expect(bumped).toEqual(
      [`test:authz:gen:p:${tenantId}:${project}`, `test:authz:gen:u:${tenantId}:${user}`].sort(),
    );
  });

  it('referential-cleanup deletes actors/grants/assignments and publishes cleanup once (idempotent)', async () => {
    const h = createHarness();
    const [, cleanup] = buildTestAuthzConsumers({
      cache: h.cache,
      clock: h.clock,
      log: silentLogger,
      keyPrefix: 'test:authz',
      repo: h.repo,
      outbox: h.outbox.port,
    });
    const ctx = { tx: fakeTx(h.world.tenantId), log: silentLogger, clock: h.clock, attempt: 1 };

    // group qa: P1 VWR aktörü + Locked sprint.manage grantee'si
    await cleanup!.handle(
      envelope(h.world.tenantId, IDENTITY_EVENTS.groupDeleted, {
        groupId: h.world.groups.qa.id,
        name: 'qa',
        memberIds: [h.world.users.carol],
        bulk: false,
      }),
      ctx,
    );
    let events = h.outbox.ofType(AUTHZ_EVENTS.changed);
    expect(events).toHaveLength(1);
    expect(events[0]?.payload).toEqual({
      change: {
        kind: 'cleanup',
        cause: 'group_deleted',
        removedActors: 1,
        removedGrants: 1,
        removedAssignments: 0,
      },
      invalidate: { tenant: true },
    });
    expect(h.store.actors.some((a) => a.id === h.world.groups.qa.id)).toBe(false);
    // ikinci teslim → 0 satır → event yok
    await cleanup!.handle(
      envelope(h.world.tenantId, IDENTITY_EVENTS.groupDeleted, {
        groupId: h.world.groups.qa.id,
        name: 'qa',
        memberIds: [],
        bulk: false,
      }),
      ctx,
    );
    expect(h.outbox.ofType(AUTHZ_EVENTS.changed)).toHaveLength(1);

    // member removed: erin (Locked worklog.add user grantee; aktör değil)
    await cleanup!.handle(
      envelope(h.world.tenantId, IDENTITY_EVENTS.memberRemoved, {
        userId: h.world.users.erin,
        removedBy: null,
      }),
      ctx,
    );
    events = h.outbox.ofType(AUTHZ_EVENTS.changed);
    expect(events[1]?.payload).toMatchObject({
      change: { kind: 'cleanup', cause: 'member_removed', removedActors: 0, removedGrants: 1 },
      invalidate: { userIds: [h.world.users.erin], tenant: true },
    });

    // project deleted: P2 (DEV←ivan, ADM←grup) + atama satırı
    await cleanup!.handle(
      envelope(h.world.tenantId, PROJECT_EVENTS.deleted, { projectId: h.world.projects.P2.id }),
      ctx,
    );
    events = h.outbox.ofType(AUTHZ_EVENTS.changed);
    expect(events[2]?.payload).toEqual({
      change: {
        kind: 'cleanup',
        cause: 'project_deleted',
        removedActors: 2,
        removedGrants: 0,
        removedAssignments: 1,
      },
      invalidate: { projectIds: [h.world.projects.P2.id], browse: true },
    });
    expect(cleanup!.name).toBe('authz.referential-cleanup');
  });
});
