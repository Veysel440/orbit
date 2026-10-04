import { ValidationError, uuidv7 } from '@orbit/core';
import type { RoleActor } from '@orbit/contracts';
import { describe, expect, it } from 'vitest';

import type { IdentityReadPort } from '../../../src/application/ports.js';
import { assertActorsExist } from '../../../src/application/references.js';
import {
  createFakeIdentityPort,
  createFakeIdentityState,
  fakeTx,
  type FakeIdentityState,
} from '../../../src/testing/index.js';
import { createHarness, type Harness } from '../helpers.js';

/**
 * A7b · BL-52 (Orta): aktör/grantee doğrulaması aktör başına bir identity çağrısı yapıyordu (`getMembership` ×N +
 * `groupExists` ×M — 5 000 aktörlük setRoleActors = 5 000 sorgu). Sözleşme (a7b-spec "authz — application"):
 * `assertActorsExist` önce TEK `groupsExist(ids, { lock: 'key_share' })`, sonra TEK `getMemberships(ids, { lock:
 * 'key_share' })` (kanonik kilit sırası G → M); eksikler tek 422'de (path verilen alan). Port anahtarları DB kanonik
 * küçük harf; BÜYÜK harfli girdi id'si eşleşir. `grants.add/replace`, `setRoleActors`, `initProject`,
 * `schemes.create(copyFrom)` bu yolu kullanır. Gözlem: fake `calls` sayaçları + `lockCalls` (spec "Sahteler").
 */
const TENANT = '0199b520-0000-7000-8000-000000000001';

/** Deterministik UUIDv7'ler: kind 1 = kullanıcı, 2 = grup, 3 = eksik kullanıcı, 4 = eksik grup. */
const idOf = (kind: number, i: number): string =>
  `0199b520-000${kind}-7000-8000-${(i + 1).toString(16).padStart(12, '0')}`;
const range = (n: number, kind: number): string[] =>
  Array.from({ length: n }, (_, i) => idOf(kind, i));

const USERS = range(50, 1);
const GROUPS = range(10, 2);
const MISSING_USERS = range(3, 3);
const MISSING_GROUPS = range(2, 4);

function population(): { state: FakeIdentityState; identity: IdentityReadPort } {
  const state = createFakeIdentityState();
  for (const id of USERS)
    state.members.set(`${TENANT}:${id}`, { status: 'active', isTenantAdmin: false });
  for (const id of GROUPS) state.groups.set(`${TENANT}:${id}`, new Set());
  return { state, identity: createFakeIdentityPort(state) };
}

const users = (ids: readonly string[]): RoleActor[] => ids.map((id) => ({ type: 'user', id }));
const groups = (ids: readonly string[]): RoleActor[] => ids.map((id) => ({ type: 'group', id }));
const ctx = () => ({ tx: fakeTx(TENANT), tenantId: TENANT });

/** Port çağrı sayaçları (spec "Sahteler": calls.{getMembership, getMemberships, groupsExist}). */
const portCalls = (state: FakeIdentityState) => {
  const calls = state.calls as unknown as Record<string, number | undefined>;
  return {
    getMembership: calls.getMembership,
    getMemberships: calls.getMemberships,
    groupsExist: calls.groupsExist,
  };
};

/** `lockCalls` karşılaştırma için kanonik (id'ler küçük harf + sıralı; sıra sözleşmesi ayrı assert'te). */
const normalizedLockCalls = (state: FakeIdentityState) =>
  (
    (state as unknown as { lockCalls?: Array<{ method: string; ids: string[]; lock?: string }> })
      .lockCalls ?? null
  )?.map((call) => ({
    method: call.method,
    ids: call.ids.map((id) => id.toLowerCase()).sort(),
    lock: call.lock,
  })) ?? null;

async function rejection(run: Promise<unknown>): Promise<unknown> {
  return run.then(
    () => null,
    (error: unknown) => error,
  );
}

describe('assertActorsExist: one batched identity call per kind (BL-52)', () => {
  it('50 user + 10 group actors are checked with exactly one groupsExist and one getMemberships call and no per-actor getMembership', async () => {
    // Arrange
    const { state, identity } = population();
    const actors = [...users(USERS), ...groups(GROUPS)];

    // Act
    await assertActorsExist({ identity }, ctx(), actors);

    // Assert
    expect(portCalls(state)).toEqual({ getMembership: 0, getMemberships: 1, groupsExist: 1 });
  });

  it('the group check runs before the membership check and both take FOR KEY SHARE (canonical lock order G → M)', async () => {
    // Arrange
    const { state, identity } = population();
    const actors = [...users(USERS), ...groups(GROUPS)];

    // Act
    await assertActorsExist({ identity }, ctx(), actors);

    // Assert
    expect(normalizedLockCalls(state)).toEqual([
      { method: 'groupsExist', ids: [...GROUPS].sort(), lock: 'key_share' },
      { method: 'getMemberships', ids: [...USERS].sort(), lock: 'key_share' },
    ]);
  });

  it('3 unknown users and 2 unknown groups among 60 known actors → one 422 on the given path listing all five', async () => {
    // Arrange
    const { identity } = population();
    const actors = [
      ...users(USERS),
      ...users(MISSING_USERS),
      ...groups(GROUPS),
      ...groups(MISSING_GROUPS),
    ];

    // Act
    const error = await rejection(assertActorsExist({ identity }, ctx(), actors, 'granteeId'));

    // Assert
    expect(error).toBeInstanceOf(ValidationError);
    const issues = (error as ValidationError).issues;
    expect(issues.map((issue) => ({ path: issue.path, code: issue.code }))).toEqual([
      { path: 'granteeId', code: 'not_found' },
    ]);
    const listed = issues[0]?.message.toLowerCase() ?? '';
    expect(
      [
        ...MISSING_USERS.map((id) => `user:${id}`),
        ...MISSING_GROUPS.map((id) => `group:${id}`),
      ].filter((ref) => !listed.includes(ref)),
    ).toEqual([]);
  });

  it('a known 422 still costs one call per kind: the unknown actors do not fall back to per-actor lookups', async () => {
    // Arrange
    const { state, identity } = population();
    const actors = [...users(USERS), ...users(MISSING_USERS), ...groups(MISSING_GROUPS)];

    // Act
    await rejection(assertActorsExist({ identity }, ctx(), actors));

    // Assert
    expect(portCalls(state)).toEqual({ getMembership: 0, getMemberships: 1, groupsExist: 1 });
  });

  it('UPPER-case ids of existing users and groups match the lower-case port keys (no 422)', async () => {
    // Arrange — port anahtarları DB kanonik küçük harf (spec: getMemberships/groupsExist anahtarı küçük harf id)
    const { identity } = population();
    const actors = [
      ...users(USERS.slice(0, 5).map((id) => id.toUpperCase())),
      ...groups(GROUPS.slice(0, 2).map((id) => id.toUpperCase())),
    ];

    // Act
    const error = await rejection(assertActorsExist({ identity }, ctx(), actors));

    // Assert
    expect(error).toBeNull();
  });
});

/** identity port kaydedicisi: aktör başına `getMembership` ve toplu çağrılar (komut düzeyi). */
function recordingIdentity(log: string[]) {
  return (inner: IdentityReadPort): IdentityReadPort => {
    const port = inner as IdentityReadPort & Record<string, unknown>;
    const batched = (name: string) => {
      const fn = port[name] as ((...args: unknown[]) => Promise<unknown>) | undefined;
      return async (...args: unknown[]) => {
        log.push(name);
        if (!fn) throw new TypeError(`fake identity port has no ${name}`);
        return fn(...args);
      };
    };
    return {
      ...inner,
      async getMembership(tx, userId) {
        log.push(`getMembership:${userId.toLowerCase()}`);
        return inner.getMembership(tx, userId);
      },
      getMemberships: batched('getMemberships'),
      groupsExist: batched('groupsExist'),
    } as IdentityReadPort;
  };
}

interface CommandCase {
  name: string;
  /** Komut + doğrulanacak aktör id'leri (kullanıcı). */
  run(h: Harness): Promise<{ actorUserIds: string[] }>;
}

const COMMANDS: CommandCase[] = [
  {
    name: 'grants.add with a user grantee',
    async run(h) {
      const erin = h.world.users.erin;
      await h.authz.grants.add(h.cmd(h.actor('alice')), h.world.schemes.Empty.id, {
        permission: 'worklog.add',
        granteeType: 'user',
        granteeId: erin,
      });
      return { actorUserIds: [erin] };
    },
  },
  {
    name: 'grants.replace with user and group grantees',
    async run(h) {
      const { erin, ivan } = h.world.users;
      await h.authz.grants.replace(h.cmd(h.actor('alice')), h.world.schemes.Empty.id, {
        grants: [
          { permission: 'worklog.add', granteeType: 'user', granteeId: erin },
          { permission: 'worklog.add', granteeType: 'user', granteeId: ivan },
          { permission: 'sprint.manage', granteeType: 'group', granteeId: h.world.groups.qa.id },
        ],
      });
      return { actorUserIds: [erin, ivan] };
    },
  },
  {
    name: 'setRoleActors with user and group actors',
    async run(h) {
      const { bob, grace, carol, dave } = h.world.users;
      await h.authz.projectAuthz.setRoleActors(
        h.cmd(h.actor('alice')),
        h.world.projects.P1.id,
        h.world.roles.DEV.id,
        {
          actors: [
            { type: 'user', id: bob },
            { type: 'user', id: grace },
            { type: 'user', id: carol },
            { type: 'user', id: dave },
            { type: 'group', id: h.world.groups['p2-admins'].id },
          ],
        },
      );
      return { actorUserIds: [carol, dave] };
    },
  },
  {
    name: 'initProject with creator and lead',
    async run(h) {
      const { carol, dave } = h.world.users;
      await h.authz.projectAuthz.initProject(h.cmd(h.actor('carol')), {
        projectId: uuidv7(),
        creatorId: carol,
        leadId: dave,
      });
      return { actorUserIds: [carol, dave] };
    },
  },
  {
    name: 'schemes.create copying a scheme with user and group grantees',
    async run(h) {
      await h.authz.schemes.create(h.cmd(h.actor('alice')), {
        name: 'Locked copy',
        copyFromSchemeId: h.world.schemes.Locked.id,
      });
      return { actorUserIds: [h.world.users.erin] };
    },
  },
];

describe('commands validate their actors through the batched path (BL-52)', () => {
  it.each(COMMANDS.map((c) => [c.name, c] as const))(
    '%s: exactly one getMemberships call and no per-actor getMembership for the validated users',
    async (_, command) => {
      // Arrange
      const log: string[] = [];
      const h = createHarness({ wrapIdentity: recordingIdentity(log) });

      // Act
      const { actorUserIds } = await command.run(h);

      // Assert
      expect({
        batched: log.filter((entry) => entry === 'getMemberships').length,
        perActor: log.filter((entry) => actorUserIds.some((id) => entry === `getMembership:${id}`)),
      }).toEqual({ batched: 1, perActor: [] });
    },
  );
});

describe('initProject: creator and lead must be tenant members (A7b)', () => {
  /** Yazım izi: proje ataması, aktör satırı, outbox. */
  const writes = (h: Harness, projectId: string) => ({
    assignment: h.store.assignments.has(`${h.world.tenantId}:${projectId}`),
    actors: h.store.actors.filter((a) => a.projectId === projectId),
    events: h.outbox.events.length,
  });

  it('a creator who is not a tenant member → 422 and nothing is written (no assignment, no actor row, no event)', async () => {
    // Arrange
    const h = createHarness();
    const projectId = uuidv7();
    const stranger = uuidv7();

    // Act
    const error = await rejection(
      h.authz.projectAuthz.initProject(h.cmd(h.actor('carol')), {
        projectId,
        creatorId: stranger,
        leadId: h.world.users.dave,
      }),
    );

    // Assert
    expect(error).toBeInstanceOf(ValidationError);
    expect((error as ValidationError).httpStatus).toBe(422);
    expect(writes(h, projectId)).toEqual({ assignment: false, actors: [], events: 0 });
  });

  it('a lead who is not a tenant member → 422 and nothing is written', async () => {
    // Arrange
    const h = createHarness();
    const projectId = uuidv7();
    const grace = h.world.users.grace; // dünya: üyeliği yok (kalıntı aktör)

    // Act
    const error = await rejection(
      h.authz.projectAuthz.initProject(h.cmd(h.actor('carol')), {
        projectId,
        creatorId: h.world.users.carol,
        leadId: grace,
      }),
    );

    // Assert
    expect(error).toBeInstanceOf(ValidationError);
    expect(writes(h, projectId)).toEqual({ assignment: false, actors: [], events: 0 });
  });

  it('creator and lead are checked with one getMemberships call under FOR KEY SHARE', async () => {
    // Arrange
    const h = createHarness();
    const { carol, dave } = h.world.users;

    // Act
    await h.authz.projectAuthz.initProject(h.cmd(h.actor('carol')), {
      projectId: uuidv7(),
      creatorId: carol,
      leadId: dave,
    });

    // Assert
    expect(normalizedLockCalls(h.identityState)).toEqual([
      { method: 'getMemberships', ids: [carol, dave].sort(), lock: 'key_share' },
    ]);
  });
});
