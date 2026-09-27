import { ConflictError } from '@orbit/core';
import { IDENTITY_EVENTS } from '@orbit/contracts';
import { describe, expect, it } from 'vitest';

import { createWorld } from './helpers.js';

/**
 * A6a · BG-39 + BG-29: grup üyesi id'si harf varyantıyla gelince `diffIds`/`includes` (JS, harf duyarlı) onu yeni
 * kullanıcı sayıyordu → mevcut üye için sahte added+removed + `group_members.changed`, mevcut üyeyi BÜYÜK harfle
 * silmek 404, eklemek "tenant üyesi değil" 422. Postgres'te (`uuid`) aynı satır. Sözleşme: `SetGroupMembersInput`
 * (`UuidSchema`) ve komut girişi (`addMember`/`removeMember` ham `userId` alır — ana ajan kararı) küçük harfe çevirir;
 * dönüş ve event kanonik id taşır. Komutlara bilerek BÜYÜK harf verilir (route param şeması tek kapı değil).
 */

async function groupWithBob() {
  const world = createWorld();
  const admin = world.addUser({ email: 'alice@acme.test', isTenantAdmin: true });
  const bob = world.addUser({ email: 'bob@acme.test' });
  const ctx = world.ctxFor(admin);
  const group = await world.identity.groups.create(ctx, { name: 'qa' });
  return { world, ctx, bob, group };
}

describe('group members: user ids are canonical lower case (BG-39, BG-29)', () => {
  it('setMembers with an existing member given in UPPER case is no change: empty diff and no group_members.changed', async () => {
    // Arrange
    const { world, ctx, bob, group } = await groupWithBob();
    await world.identity.groups.setMembers(ctx, group.id, { userIds: [bob] });
    world.outbox.clear();

    // Act
    const result = await world.identity.groups.setMembers(ctx, group.id, {
      userIds: [bob.toUpperCase()],
    });

    // Assert
    expect({
      result,
      events: world.outbox.ofType(IDENTITY_EVENTS.groupMembersChanged),
    }).toEqual({ result: { added: [], removed: [] }, events: [] });
  });

  it('setMembers with the same new user in UPPER and lower case adds exactly one lower-case member', async () => {
    // Arrange
    const { world, ctx, bob, group } = await groupWithBob();
    world.outbox.clear();

    // Act
    const result = await world.identity.groups.setMembers(ctx, group.id, {
      userIds: [bob.toUpperCase(), bob],
    });

    // Assert
    expect({
      result,
      payload: world.outbox.ofType(IDENTITY_EVENTS.groupMembersChanged)[0]?.payload,
    }).toEqual({
      result: { added: [bob], removed: [] },
      payload: { groupId: group.id, added: [bob], removed: [], bulk: false },
    });
  });

  it('addMember with the UPPER-case id of an existing member → ConflictError (already in group)', async () => {
    // Arrange
    const { world, ctx, bob, group } = await groupWithBob();
    await world.identity.groups.addMember(ctx, group.id, bob);

    // Act
    const run = world.identity.groups.addMember(ctx, group.id, bob.toUpperCase());

    // Assert
    await expect(run).rejects.toBeInstanceOf(ConflictError);
  });

  it('removeMember with the UPPER-case id of an existing member removes it and publishes the lower-case id', async () => {
    // Arrange
    const { world, ctx, bob, group } = await groupWithBob();
    await world.identity.groups.addMember(ctx, group.id, bob);
    world.outbox.clear();

    // Act
    await world.identity.groups.removeMember(ctx, group.id, bob.toUpperCase());

    // Assert
    expect(world.outbox.ofType(IDENTITY_EVENTS.groupMembersChanged).map((e) => e.payload)).toEqual([
      { groupId: group.id, added: [], removed: [bob], bulk: false },
    ]);
  });
});

describe('group update/delete events carry the canonical group id (A6a review, BG-39)', () => {
  it('updateGroup with the UPPER-case id publishes group.updated with the lower-case aggregate and payload id', async () => {
    // Arrange
    const { world, ctx, group } = await groupWithBob();
    world.outbox.clear();

    // Act
    await world.identity.groups.update(ctx, group.id.toUpperCase(), { name: 'qa-renamed' });

    // Assert
    const [event] = world.outbox.ofType(IDENTITY_EVENTS.groupUpdated);
    expect({
      aggregateId: event?.aggregateId,
      groupId: (event?.payload as { groupId?: string } | undefined)?.groupId,
    }).toEqual({ aggregateId: group.id, groupId: group.id });
  });

  it('deleteGroup with the UPPER-case id publishes group.deleted with the lower-case aggregate and payload id', async () => {
    // Arrange
    const { world, ctx, group } = await groupWithBob();
    world.outbox.clear();

    // Act
    await world.identity.groups.delete(ctx, group.id.toUpperCase());

    // Assert
    const [event] = world.outbox.ofType(IDENTITY_EVENTS.groupDeleted);
    expect({
      aggregateId: event?.aggregateId,
      groupId: (event?.payload as { groupId?: string } | undefined)?.groupId,
    }).toEqual({ aggregateId: group.id, groupId: group.id });
  });
});
