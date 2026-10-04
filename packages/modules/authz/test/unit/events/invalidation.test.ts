import { FixedClock, silentLogger, uuidv7, type EventEnvelope } from '@orbit/core';
import {
  AUTHZ_EVENTS,
  IDENTITY_EVENTS,
  type AuthzChange,
  type GroupDeletedPayload,
  type GroupMembersChangedPayload,
  type TenantMemberRemovedPayload,
  type TenantMemberUpdatedPayload,
} from '@orbit/contracts';
import { describe, expect, it } from 'vitest';

import {
  PROJECT_EVENTS,
  cacheKeys,
  createMemoryCacheStore,
  genTargetKey,
  gensForEvent,
  gensForInvalidate,
  type EventGens,
  type GenTarget,
} from '../../../src/index.js';
import {
  buildTestAuthzConsumers,
  createFakeIdentityPort,
  createFakeIdentityState,
  createInMemoryAuthzRepository,
  createInMemoryAuthzStore,
  createInMemoryOutbox,
  fakeTx,
} from '../../../src/testing/index.js';

/** Invalidator testleri identity okumaz; cleanup consumer kurulumu için boş sahte port (A7b BG-67/68). */
const noIdentity = () => createFakeIdentityPort(createFakeIdentityState());
import { capturingLogger, createHarness, recordingCache, type CacheCall } from '../helpers.js';

const u1 = uuidv7();
const u2 = uuidv7();
const p1 = uuidv7();

const keysOf = (targets: readonly GenTarget[]): string[] => targets.map(genTargetKey).sort();

/** `gensForEvent` sonucu karşılaştırılabilir biçimde (BL-92): sıralı gen anahtarları + bozuk payload bayrağı. */
const mapped = (result: EventGens): { keys: string[]; malformed: boolean } => ({
  keys: keysOf(result.targets),
  malformed: result.malformed,
});

// Sözleşme literal'leri (BL-92): identity payload'ları contracts interface'lerine bağlı; eksik alan = bozuk.
const memberUpdatedPayload = {
  userId: u1,
  status: 'suspended',
  isTenantAdmin: false,
  previous: { status: 'active', isTenantAdmin: false },
} satisfies TenantMemberUpdatedPayload;
const memberRemovedPayload = { userId: u1, removedBy: null } satisfies TenantMemberRemovedPayload;

/** Deterministik, harf karışık id'ler: A6a öncesi stream mesajlarındaki BÜYÜK harfli uuid'ler. */
const LEGACY_USER = '0199abcd-ef01-7abc-8def-0123456789ab';
const LEGACY_OTHER = '0199fedc-ba98-7fed-bcba-fedcba987654';
const LEGACY_GROUP = '0199aaaa-bbbb-7ccc-addd-eeeeffffaaaa';

describe('invalidation mapping (plan §7.5 table)', () => {
  it('invalidate block → gen targets', () => {
    expect(keysOf(gensForInvalidate({}))).toEqual([]);
    expect(keysOf(gensForInvalidate({ tenant: true }))).toEqual(['t']);
    expect(keysOf(gensForInvalidate({ userIds: [u1, u2, u1] }))).toEqual(
      [`u:${u1}`, `u:${u2}`].sort(),
    );
    expect(keysOf(gensForInvalidate({ projectIds: [p1], browse: true }))).toEqual(['b', `p:${p1}`]);
  });

  it('identity events with full contract payloads map to user/tenant gens and are not malformed', () => {
    expect(mapped(gensForEvent(IDENTITY_EVENTS.memberUpdated, memberUpdatedPayload))).toEqual({
      keys: [`u:${u1}`],
      malformed: false,
    });
    expect(mapped(gensForEvent(IDENTITY_EVENTS.memberRemoved, memberRemovedPayload))).toEqual({
      keys: [`u:${u1}`],
      malformed: false,
    });
    expect(
      mapped(
        gensForEvent(IDENTITY_EVENTS.groupMembersChanged, {
          groupId: p1,
          added: [u1],
          removed: [u2],
          bulk: false,
        } satisfies GroupMembersChangedPayload),
      ),
    ).toEqual({ keys: [`u:${u1}`, `u:${u2}`].sort(), malformed: false });
    expect(
      mapped(
        gensForEvent(IDENTITY_EVENTS.groupMembersChanged, {
          groupId: p1,
          added: [],
          removed: [],
          bulk: true,
        } satisfies GroupMembersChangedPayload),
      ),
    ).toEqual({ keys: ['t'], malformed: false });
    expect(
      mapped(
        gensForEvent(IDENTITY_EVENTS.groupDeleted, {
          groupId: p1,
          name: 'qa',
          memberIds: [u1],
          bulk: false,
        } satisfies GroupDeletedPayload),
      ),
    ).toEqual({ keys: [`u:${u1}`], malformed: false });
    expect(
      mapped(
        gensForEvent(IDENTITY_EVENTS.groupDeleted, {
          groupId: p1,
          name: 'qa',
          memberIds: [],
          bulk: true,
        } satisfies GroupDeletedPayload),
      ),
    ).toEqual({ keys: ['t'], malformed: false });
    expect(
      mapped(
        gensForEvent(IDENTITY_EVENTS.groupDeleted, {
          groupId: p1,
          name: 'qa',
          memberIds: [],
          bulk: false,
        } satisfies GroupDeletedPayload),
      ),
    ).toEqual({ keys: ['t'], malformed: false });
  });

  it('project events (planned M1 shapes); project.updated without a lead change is not malformed', () => {
    expect(
      mapped(
        gensForEvent(PROJECT_EVENTS.updated, {
          projectId: p1,
          changes: [{ field: 'name', from: 'a', to: 'b' }],
        }),
      ),
    ).toEqual({ keys: [], malformed: false });
    expect(
      mapped(
        gensForEvent(PROJECT_EVENTS.updated, {
          projectId: p1,
          changes: [{ field: 'lead', from: u1, to: u2 }],
        }),
      ),
    ).toEqual({ keys: ['b', `p:${p1}`, `u:${u1}`, `u:${u2}`].sort(), malformed: false });
    expect(
      mapped(
        gensForEvent(PROJECT_EVENTS.updated, {
          projectId: p1,
          changes: [{ field: 'lead', from: null, to: u2 }],
        }),
      ),
    ).toEqual({ keys: ['b', `p:${p1}`, `u:${u2}`].sort(), malformed: false });
    expect(mapped(gensForEvent(PROJECT_EVENTS.deleted, { projectId: p1 }))).toEqual({
      keys: ['b', `p:${p1}`],
      malformed: false,
    });
  });

  it('an event type the invalidator does not listen to maps to no targets and is not malformed', () => {
    expect(gensForEvent('issue.updated', {})).toEqual({ targets: [], malformed: false });
  });

  // BL-92: bozuk payload artık sessizce `[]` değil — güvenli taraf tenant gen'i + `malformed` bayrağı (consumer WARN).
  // Eski `tenant_member.updated { nope: 1 } → []` beklentisi buradaki tablonun 2. satırı oldu.
  it.each<[string, unknown]>([
    [AUTHZ_EVENTS.changed, { change: { kind: 'bogus' } }],
    [IDENTITY_EVENTS.memberUpdated, { nope: 1 }],
    [IDENTITY_EVENTS.memberRemoved, { userId: 'not-a-uuid', removedBy: null }],
    [
      IDENTITY_EVENTS.groupMembersChanged,
      { groupId: p1, added: ['not-a-uuid'], removed: [], bulk: false },
    ],
    [IDENTITY_EVENTS.groupDeleted, { groupId: p1, name: 'qa', memberIds: 'u1', bulk: false }],
    [PROJECT_EVENTS.updated, { projectId: 'not-a-uuid', changes: [] }],
    [PROJECT_EVENTS.deleted, {}],
  ])(
    'malformed %s payload bumps the tenant gen and is flagged malformed (BL-92: no silent invalidation loss)',
    (eventType, payload) => {
      expect(gensForEvent(eventType, payload)).toEqual({
        targets: [{ kind: 't' }],
        malformed: true,
      });
    },
  );

  // Contracts şemalarında `.default` yok: eski yerel kopyalar eksik alanı varsayılanla doldurup kullanıcı
  // gen'lerine gidiyordu (ör. `bulk` yok → false → yalnızca listelenenler) — sözleşme dışı mesaj tenant gen'i yeniler.
  it.each<[string, string, unknown]>([
    [
      'tenant_member.updated without status/isTenantAdmin/previous',
      IDENTITY_EVENTS.memberUpdated,
      { userId: u1, status: 'suspended' },
    ],
    ['tenant_member.removed without removedBy', IDENTITY_EVENTS.memberRemoved, { userId: u1 }],
    [
      'group_members.changed without bulk',
      IDENTITY_EVENTS.groupMembersChanged,
      { groupId: p1, added: [u1], removed: [u2] },
    ],
    [
      'group.deleted without memberIds',
      IDENTITY_EVENTS.groupDeleted,
      { groupId: p1, name: 'qa', bulk: false },
    ],
  ])(
    '%s is malformed: tenant gen instead of defaulted user gens (BL-92: no .default)',
    (_, eventType, payload) => {
      expect(gensForEvent(eventType, payload)).toEqual({
        targets: [{ kind: 't' }],
        malformed: true,
      });
    },
  );

  it.each<[string, string, unknown, string[]]>([
    [
      'tenant_member.updated',
      IDENTITY_EVENTS.memberUpdated,
      { ...memberUpdatedPayload, userId: LEGACY_USER.toUpperCase() },
      [`u:${LEGACY_USER}`],
    ],
    [
      'tenant_member.removed',
      IDENTITY_EVENTS.memberRemoved,
      { userId: LEGACY_USER.toUpperCase(), removedBy: LEGACY_OTHER.toUpperCase() },
      [`u:${LEGACY_USER}`],
    ],
    [
      'group_members.changed',
      IDENTITY_EVENTS.groupMembersChanged,
      {
        groupId: LEGACY_GROUP.toUpperCase(),
        added: [LEGACY_OTHER.toUpperCase()],
        removed: [LEGACY_USER.toUpperCase()],
        bulk: false,
      },
      [`u:${LEGACY_OTHER}`, `u:${LEGACY_USER}`].sort(),
    ],
    [
      'group.deleted',
      IDENTITY_EVENTS.groupDeleted,
      {
        groupId: LEGACY_GROUP.toUpperCase(),
        name: 'QA',
        memberIds: [LEGACY_USER.toUpperCase()],
        bulk: false,
      },
      [`u:${LEGACY_USER}`],
    ],
  ])(
    'old (pre-A6a) %s message with UPPER-case ids is not malformed and bumps lower-case user gens',
    (_, eventType, payload, keys) => {
      expect(mapped(gensForEvent(eventType, payload))).toEqual({ keys, malformed: false });
    },
  );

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
        gensForEvent(AUTHZ_EVENTS.changed, { change: c.change, invalidate: c.invalidate }).targets,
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

/** Payload'a konan nöbetçi metin: hiçbir log argümanında görünmemeli (BL-92 — log'a payload değeri girmez). */
const SENTINEL = 'SENTINEL-PAYLOAD-VALUE';

/** Bozuk `group_members.changed`: `added` uuid değil (nöbetçi) ve `bulk` yok. */
const malformedGroupMembersChanged = { groupId: p1, added: [SENTINEL], removed: [] };

/** Kaydedici logger + kaydedici cache ile cache-invalidator; logger hem deps'e hem consumer ctx'ine verilir. */
function invalidatorWithCapture() {
  const clock = new FixedClock('2026-09-15T10:00:00.000Z');
  const calls: CacheCall[] = [];
  const log = capturingLogger();
  const [invalidator] = buildTestAuthzConsumers({
    cache: recordingCache(createMemoryCacheStore(clock), [], calls),
    clock,
    log,
    keyPrefix: 'test:authz',
    identity: noIdentity(),
    repo: createInMemoryAuthzRepository(createInMemoryAuthzStore({ now: () => clock.now() })),
    outbox: createInMemoryOutbox({ clock }).port,
  });
  const tenantId = uuidv7();
  return {
    invalidator: invalidator!,
    calls,
    log,
    tenantId,
    keys: cacheKeys('test:authz'),
    ctx: { tx: fakeTx(tenantId), log, clock, attempt: 1 },
  };
}

const setManyKeys = (calls: readonly CacheCall[]): string[][] =>
  calls
    .filter((call) => call.op === 'setMany')
    .map((call) => (call.entries ?? []).map((entry) => entry.key));

describe('consumers', () => {
  it('cache-invalidator bumps exactly the mapped gen keys; missing keys are created', async () => {
    const clock = new FixedClock();
    const cache = createMemoryCacheStore(clock);
    const [invalidator] = buildTestAuthzConsumers({
      cache,
      clock,
      log: silentLogger,
      keyPrefix: 'test:authz',
      identity: noIdentity(),
      repo: createInMemoryAuthzRepository({
        roles: new Map(),
        schemes: new Map(),
        grants: new Map(),
        actors: [],
        assignments: new Map(),
        calls: { loadRules: 0 },
        now: () => new Date(0),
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
      identity: noIdentity(),
      repo: createInMemoryAuthzRepository(createInMemoryAuthzStore({ now: () => clock.now() })),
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
      identity: noIdentity(),
      repo: createInMemoryAuthzRepository(createInMemoryAuthzStore({ now: () => clock.now() })),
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

  it('cache-invalidator bumps only the tenant gen for a malformed group_members.changed (BL-92: no silent loss)', async () => {
    // Arrange
    const h = invalidatorWithCapture();

    // Act
    await h.invalidator.handle(
      envelope(h.tenantId, IDENTITY_EVENTS.groupMembersChanged, malformedGroupMembersChanged),
      h.ctx,
    );

    // Assert — tek pipeline, tek anahtar: genTenant
    expect(setManyKeys(h.calls)).toEqual([[h.keys.genTenant(h.tenantId)]]);
  });

  it('cache-invalidator logs exactly one warn with eventId/eventType/tenantId and no payload value for a malformed payload (BL-92)', async () => {
    // Arrange
    const h = invalidatorWithCapture();
    const event = envelope(
      h.tenantId,
      IDENTITY_EVENTS.groupMembersChanged,
      malformedGroupMembersChanged,
    );

    // Act
    await h.invalidator.handle(event, h.ctx);

    // Assert
    const warnings = h.log.warnings();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.obj).toMatchObject({
      eventId: event.eventId,
      eventType: IDENTITY_EVENTS.groupMembersChanged,
      tenantId: h.tenantId,
    });
    expect(JSON.stringify(h.log.entries)).not.toContain(SENTINEL);
  });

  it('cache-invalidator does not warn for a valid group_members.changed and bumps the listed user gens', async () => {
    // Arrange
    const h = invalidatorWithCapture();
    const payload = {
      groupId: p1,
      added: [u1],
      removed: [u2],
      bulk: false,
    } satisfies GroupMembersChangedPayload;

    // Act
    await h.invalidator.handle(
      envelope(h.tenantId, IDENTITY_EVENTS.groupMembersChanged, payload),
      h.ctx,
    );

    // Assert
    expect({
      warnings: h.log.warnings(),
      bumped: setManyKeys(h.calls).map((keys) => [...keys].sort()),
    }).toEqual({
      warnings: [],
      bumped: [[h.keys.genUser(h.tenantId, u1), h.keys.genUser(h.tenantId, u2)].sort()],
    });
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
      identity: createFakeIdentityPort(h.identityState),
    });
    const ctx = { tx: fakeTx(h.world.tenantId), log: silentLogger, clock: h.clock, attempt: 1 };

    // group qa: P1 VWR aktörü + Locked sprint.manage grantee'si — grup identity'den gerçekten silinmiş (BG-67)
    h.identityState.groups.delete(`${h.world.tenantId}:${h.world.groups.qa.id}`);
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

    // member removed: erin (Locked worklog.add user grantee; aktör değil) — üyelik gerçekten yok (BG-68 uzlaştırma)
    h.identityState.members.delete(`${h.world.tenantId}:${h.world.users.erin}`);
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
