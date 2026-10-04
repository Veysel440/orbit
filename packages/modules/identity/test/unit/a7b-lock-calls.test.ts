import { ValidationError } from '@orbit/core';
import { EVENT_USER_LIST_CAP } from '@orbit/contracts';
import { describe, expect, it } from 'vitest';

import type { CommandCtx } from '../../src/application/context.js';
import { countRepoCalls, createWorld, type CountedRepo, type World } from './helpers.js';

/**
 * A7b — identity komutlarının repository'ye verdiği kilit/okuma biçimi (sözleşme: scratchpad a7b-spec.md). Kanonik kilit
 * sırası S → R → G(groups) → M(tenant_members) → çocuk satırlar; bu dosya identity tarafını çağrı sırası + argümanla
 * pinler (fake kilit almaz; gerçek kilit davranışı test/integration/*.concurrency.test.ts).
 *
 *  - BL-52: `assertEligible` aday başına `members.find` yerine TEK `members.states(tx, ids, { lock: 'key_share' })`.
 *  - BG-77: `addGroupMember` / `setGroupMembers` / `removeGroupMember` grubu `{ lock: 'no_key_update' }` ile okur.
 *  - BL-198 + S4: `deleteGroup` grubu `{ lock: 'update' }` ile okur, sonra `memberIds(…, { limit: CAP + 1 })`.
 *  - BL-198: `removeMember` üyeliği `{ lock: 'update' }` ile `groupIdsOf`'tan ÖNCE okur.
 * Bugün KIRMIZI: yeni argümanlar/metotlar yok (`members.states` çağrılmaz, `find` aday başına).
 */

interface Counted {
  world: World;
  counted: CountedRepo;
  ctx: CommandCtx;
  admin: string;
}

/** Sayaçlı repository ile dünya; Arrange çağrıları `counted.reset()` ile Act'ten ayrılır. */
function countedWorld(): Counted {
  const counters: CountedRepo[] = [];
  const world = createWorld({
    wrapRepo: (repo) => {
      const counter = countRepoCalls(repo);
      counters.push(counter);
      return counter.repo;
    },
  });
  const [counted] = counters;
  if (counted === undefined) throw new Error('wrapRepo was not applied');
  const admin = world.addUser({ email: 'alice@acme.test', isTenantAdmin: true });
  return { world, counted, ctx: world.ctxFor(admin), admin };
}

/** Yalnızca verilen metotların çağrı sırası (diğerleri süzülür). */
function sequenceOf(counted: CountedRepo, methods: readonly string[]): string[] {
  return counted.sequence().filter((name) => methods.includes(name));
}

/** `members.states` çağrılarının (ids sıralı) + seçenek özeti — sıra sözleşmesi `diffIds`'e bırakılır. */
function statesCalls(counted: CountedRepo): Array<{ ids: string[]; opts: unknown }> {
  return counted.argsOf('members.states').map(([ids, opts]) => ({
    ids: [...(ids as readonly string[])].sort(),
    opts,
  }));
}

describe('A7b · BL-52: assertEligible reads candidate memberships in one batched key-share call', () => {
  it('setGroupMembers adding 50 users calls members.states once with the 50 ids and { lock: key_share } and never members.find', async () => {
    // Arrange
    const { world, counted, ctx } = countedWorld();
    const userIds = Array.from({ length: 50 }, (_, i) =>
      world.addUser({ email: `m${i}@acme.test` }),
    );
    const group = await world.identity.groups.create(ctx, { name: 'qa' });
    counted.reset();

    // Act
    await world.identity.groups.setMembers(ctx, group.id, { userIds });

    // Assert
    expect({
      find: counted.calls()['members.find'] ?? 0,
      states: statesCalls(counted),
    }).toEqual({
      find: 0,
      states: [{ ids: [...userIds].sort(), opts: { lock: 'key_share' } }],
    });
  });

  it('addGroupMember calls members.states once with [userId] and { lock: key_share } and never members.find', async () => {
    // Arrange
    const { world, counted, ctx } = countedWorld();
    const bob = world.addUser({ email: 'bob@acme.test' });
    const group = await world.identity.groups.create(ctx, { name: 'qa' });
    counted.reset();

    // Act
    await world.identity.groups.addMember(ctx, group.id, bob);

    // Assert
    expect({
      find: counted.calls()['members.find'] ?? 0,
      states: statesCalls(counted),
    }).toEqual({ find: 0, states: [{ ids: [bob], opts: { lock: 'key_share' } }] });
  });

  // yeşil kilit (bugün de): toplu okuma tek tek okumayla aynı kararı verir — her uygunsuz aday ayrı issue, hiçbiri eklenmez
  it('setGroupMembers with a non-member and a suspended member among three candidates → ValidationError with one userIds issue each, nobody is added', async () => {
    // Arrange
    const { world, ctx } = countedWorld();
    const ok = world.addUser({ email: 'ok@acme.test' });
    const frank = world.addUser({ email: 'frank@acme.test', status: 'suspended' });
    const stranger = '0192b2f0-0000-7000-8000-00000000abcd';
    const group = await world.identity.groups.create(ctx, { name: 'qa' });

    // Act
    const error = await world.identity.groups
      .setMembers(ctx, group.id, { userIds: [ok, frank, stranger] })
      .then(
        () => undefined,
        (e: unknown) => e,
      );

    // Assert
    expect(error).toBeInstanceOf(ValidationError);
    expect({
      paths: (error as ValidationError).issues.map((issue) => issue.path),
      memberCount: (await world.identity.groups.get(ctx, group.id)).memberCount,
    }).toEqual({ paths: ['userIds', 'userIds'], memberCount: 0 });
  });
});

describe('A7b · BG-77: group membership commands read the group with FOR NO KEY UPDATE (capacity count serialized)', () => {
  it.each(['addMember', 'setMembers', 'removeMember'] as const)(
    'groups.%s reads the group once with { lock: no_key_update }',
    async (command) => {
      // Arrange
      const { world, counted, ctx } = countedWorld();
      const bob = world.addUser({ email: 'bob@acme.test' });
      const carol = world.addUser({ email: 'carol@acme.test' });
      const group = await world.identity.groups.create(ctx, { name: 'qa' });
      await world.identity.groups.addMember(ctx, group.id, carol);
      counted.reset();

      // Act
      if (command === 'addMember') await world.identity.groups.addMember(ctx, group.id, bob);
      else if (command === 'setMembers') {
        await world.identity.groups.setMembers(ctx, group.id, { userIds: [bob] });
      } else await world.identity.groups.removeMember(ctx, group.id, carol);

      // Assert
      expect(counted.argsOf('groups.findById')).toEqual([[group.id, { lock: 'no_key_update' }]]);
    },
  );

  it('setGroupMembers takes the group lock before the member key-share read (canonical order G → M)', async () => {
    // Arrange
    const { world, counted, ctx } = countedWorld();
    const bob = world.addUser({ email: 'bob@acme.test' });
    const group = await world.identity.groups.create(ctx, { name: 'qa' });
    counted.reset();

    // Act
    await world.identity.groups.setMembers(ctx, group.id, { userIds: [bob] });

    // Assert
    expect(sequenceOf(counted, ['groups.findById', 'members.states', 'groups.addMembers'])).toEqual(
      ['groups.findById', 'members.states', 'groups.addMembers'],
    );
  });
});

describe('A7b · BL-198 + S4: deleteGroup locks the group, then reads at most CAP + 1 member ids', () => {
  it(`deleteGroup calls groups.memberIds once with { limit: EVENT_USER_LIST_CAP + 1 } (${EVENT_USER_LIST_CAP + 1})`, async () => {
    // Arrange
    const { world, counted, ctx } = countedWorld();
    const bob = world.addUser({ email: 'bob@acme.test' });
    const group = await world.identity.groups.create(ctx, { name: 'qa' });
    await world.identity.groups.addMember(ctx, group.id, bob);
    counted.reset();

    // Act
    await world.identity.groups.delete(ctx, group.id);

    // Assert
    expect(counted.argsOf('groups.memberIds')).toEqual([
      [group.id, { limit: EVENT_USER_LIST_CAP + 1 }],
    ]);
  });

  it('deleteGroup reads the group with { lock: update } before the member read and the delete', async () => {
    // Arrange
    const { world, counted, ctx } = countedWorld();
    const group = await world.identity.groups.create(ctx, { name: 'qa' });
    counted.reset();

    // Act
    await world.identity.groups.delete(ctx, group.id);

    // Assert
    expect({
      findById: counted.argsOf('groups.findById'),
      order: sequenceOf(counted, ['groups.findById', 'groups.memberIds', 'groups.delete']),
    }).toEqual({
      findById: [[group.id, { lock: 'update' }]],
      order: ['groups.findById', 'groups.memberIds', 'groups.delete'],
    });
  });
});

describe('A7b · BL-198: removeMember locks the membership row before listing its groups', () => {
  it('removeMember: admin guard → members.find with { lock: update } → groups.groupIdsOf → members.delete', async () => {
    // Arrange
    const { world, counted, ctx } = countedWorld();
    const bob = world.addUser({ email: 'bob@acme.test' });
    const group = await world.identity.groups.create(ctx, { name: 'qa' });
    await world.identity.groups.addMember(ctx, group.id, bob);
    counted.reset();

    // Act
    await world.identity.members.remove(ctx, bob);

    // Assert
    expect({
      find: counted.argsOf('members.find'),
      order: sequenceOf(counted, [
        'members.lockAdminGuard',
        'members.find',
        'groups.groupIdsOf',
        'members.delete',
      ]),
    }).toEqual({
      find: [[bob, { lock: 'update' }]],
      order: ['members.lockAdminGuard', 'members.find', 'groups.groupIdsOf', 'members.delete'],
    });
  });
});
