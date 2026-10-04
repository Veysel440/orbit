import { ConflictError, NotFoundError, ValidationError, uuidv7 } from '@orbit/core';
import { describe, expect, it } from 'vitest';

import type { CommandCtx } from '../../src/application/context.js';
import { GROUP_LIMITS, assertGroupMemberCapacity } from '../../src/domain/group.js';
import { countRepoCalls, createWorld, type CountedRepo, type World } from './helpers.js';

/**
 * BL-51 (A7a): `getGroup`/`updateGroup`/`addGroupMember`/`removeGroupMember` yalnızca `.length` ve `includes` için
 * ≤ 10 000 uuid'lik `groups.memberIds` çekiyordu. Hedef: sayım `groups.memberCount` (count(*)), üyelik denetimi
 * `groups.isMember` (PK); `memberIds` yalnızca `setGroupMembers` (replace diff), `deleteGroup` (`group.deleted`
 * payload'u) ve read-port `listGroupMemberIds`'te kalır.
 *
 * İki blok:
 *  - repo çağrı sayacı — bugün KIRMIZI (use-case'ler `memberIds` çağırıyor, yeni port metotları yok); `setMembers`/
 *    `delete` kilitleri YEŞİL (kalan çağıranlar bilinçli, değişirse burası haber verir);
 *  - davranış kilitleri — bugün YEŞİL, düzeltmeden sonra da yeşil kalmalı: `memberCount` gerçek sayı (BL-83 parçası),
 *    hata önceliği 404 grup → 409 zaten grupta → 422 kapasite → 422 uygunluk, HTTP gövdesi değişmez.
 * Repository sözleşmesi (`memberCount`/`isMember`, fake ↔ Postgres): test/contract/identity-repository.contract.ts.
 */

interface CountedGroup {
  world: World;
  counted: CountedRepo;
  ctx: CommandCtx;
  groupId: string;
  members: string[];
  /** Tenant üyesi (aktif), grupta değil. */
  outsider: string;
}

/** İki üyeli grup; Arrange komutlarının repo çağrıları sayaçtan silinir (yalnızca Act sayılır). */
async function countedGroup(): Promise<CountedGroup> {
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
  const ctx = world.ctxFor(admin);
  const members = [world.addUser({}), world.addUser({})];
  const outsider = world.addUser({ email: 'carol@acme.test' });
  const group = await world.identity.groups.create(ctx, { name: 'qa' });
  await world.identity.groups.setMembers(ctx, group.id, { userIds: members });
  counted.reset();
  return { world, counted, ctx, groupId: group.id, members, outsider };
}

/** Üye kümesine erişen üç repo metodunun Act içindeki çağrı sayısı (çağrılmayan → 0). */
function memberSetCalls(counted: CountedRepo): {
  memberIds: number;
  memberCount: number;
  isMember: number;
} {
  const calls = counted.calls();
  return {
    memberIds: calls['groups.memberIds'] ?? 0,
    memberCount: calls['groups.memberCount'] ?? 0,
    isMember: calls['groups.isMember'] ?? 0,
  };
}

/**
 * Kapasite senaryoları: `count` grup üyeliğini store'a doğrudan yazar (komut yolu üye başına `assertEligible` olurdu).
 * Id'ler deterministik UUIDv7 biçimi (sabit önek + sıra no): 10 000 × `uuidv7()` testi bütçenin üstüne taşıyordu;
 * önek gerçek saatten üretilen `addUser` id'leriyle çakışmaz.
 */
function fillGroup(world: World, groupId: string, count: number): void {
  for (let i = 0; i < count; i += 1) {
    const userId = `0192b2f0-0000-7000-8000-${i.toString(16).padStart(12, '0')}`;
    world.store.groupMembers.set(`${world.tenantId}:${groupId}:${userId}`, {
      tenantId: world.tenantId,
      groupId,
      userId,
    });
  }
}

async function rejectionOf(run: Promise<unknown>): Promise<unknown> {
  return run.then(
    () => undefined,
    (error: unknown) => error,
  );
}

/** Domain'in kapasite reddi (`limit + 1`): mesaj metni sabitlenmeden "uygunluk değil kapasite" ayrımı için. */
function capacityIssues(): ValidationError['issues'] {
  try {
    assertGroupMemberCapacity(GROUP_LIMITS.membersPerGroup + 1);
  } catch (error) {
    if (error instanceof ValidationError) return error.issues;
  }
  throw new Error('assertGroupMemberCapacity did not reject limit + 1');
}

describe('BL-51: group commands read count / membership without loading member ids (repo call counter)', () => {
  it('groups.get reads the count with one memberCount(groupId) and never calls groups.memberIds', async () => {
    // Arrange
    const { world, counted, ctx, groupId } = await countedGroup();

    // Act
    await world.identity.groups.get(ctx, groupId);

    // Assert
    expect({
      calls: memberSetCalls(counted),
      memberCountArgs: counted.argsOf('groups.memberCount'),
    }).toEqual({
      calls: { memberIds: 0, memberCount: 1, isMember: 0 },
      memberCountArgs: [[groupId]],
    });
  });

  it('groups.update with a rename reads the count with one memberCount(groupId) and never calls groups.memberIds', async () => {
    // Arrange
    const { world, counted, ctx, groupId } = await countedGroup();

    // Act
    await world.identity.groups.update(ctx, groupId, { name: 'qa-renamed' });

    // Assert
    expect({
      calls: memberSetCalls(counted),
      memberCountArgs: counted.argsOf('groups.memberCount'),
    }).toEqual({
      calls: { memberIds: 0, memberCount: 1, isMember: 0 },
      memberCountArgs: [[groupId]],
    });
  });

  it('groups.update without changes (no-op) reads the count with one memberCount(groupId) and never calls groups.memberIds', async () => {
    // Arrange
    const { world, counted, ctx, groupId } = await countedGroup();

    // Act
    await world.identity.groups.update(ctx, groupId, { name: 'qa' });

    // Assert
    expect({
      calls: memberSetCalls(counted),
      memberCountArgs: counted.argsOf('groups.memberCount'),
    }).toEqual({
      calls: { memberIds: 0, memberCount: 1, isMember: 0 },
      memberCountArgs: [[groupId]],
    });
  });

  it('groups.addMember checks with one isMember(groupId, userId) and one memberCount(groupId) and never calls groups.memberIds', async () => {
    // Arrange
    const { world, counted, ctx, groupId, outsider } = await countedGroup();

    // Act
    await world.identity.groups.addMember(ctx, groupId, outsider);

    // Assert
    expect({
      calls: memberSetCalls(counted),
      isMemberArgs: counted.argsOf('groups.isMember'),
      memberCountArgs: counted.argsOf('groups.memberCount'),
    }).toEqual({
      calls: { memberIds: 0, memberCount: 1, isMember: 1 },
      isMemberArgs: [[groupId, outsider]],
      memberCountArgs: [[groupId]],
    });
  });

  it('groups.removeMember checks with one isMember(groupId, userId) and never calls groups.memberIds', async () => {
    // Arrange
    const { world, counted, ctx, groupId, members } = await countedGroup();
    const [bob] = members;

    // Act
    await world.identity.groups.removeMember(ctx, groupId, bob!);

    // Assert
    expect({
      calls: memberSetCalls(counted),
      isMemberArgs: counted.argsOf('groups.isMember'),
    }).toEqual({
      calls: { memberIds: 0, memberCount: 0, isMember: 1 },
      isMemberArgs: [[groupId, bob]],
    });
  });

  // ---- bilinçli kalan çağıranlar (bugün ve düzeltmeden sonra YEŞİL) ----

  it('groups.setMembers still loads groups.memberIds once for the replace diff (deliberate remaining caller)', async () => {
    // Arrange
    const { world, counted, ctx, groupId, members, outsider } = await countedGroup();

    // Act
    await world.identity.groups.setMembers(ctx, groupId, { userIds: [members[0]!, outsider] });

    // Assert
    expect(memberSetCalls(counted)).toEqual({ memberIds: 1, memberCount: 0, isMember: 0 });
  });

  it('groups.delete still loads groups.memberIds once for the group.deleted payload (deliberate remaining caller)', async () => {
    // Arrange
    const { world, counted, ctx, groupId } = await countedGroup();

    // Act
    await world.identity.groups.delete(ctx, groupId);

    // Assert
    expect(memberSetCalls(counted)).toEqual({ memberIds: 1, memberCount: 0, isMember: 0 });
  });
});

describe('BL-51 / BL-83: group memberCount and error precedence (behaviour lock, green before and after)', () => {
  it('groups.get memberCount follows the real member count: 0 → setMembers 3 → addMember 4 → removeMember 3', async () => {
    // Arrange
    const world = createWorld();
    const admin = world.addUser({ email: 'alice@acme.test', isTenantAdmin: true });
    const ctx = world.ctxFor(admin);
    const [u1, u2, u3, u4] = Array.from({ length: 4 }, () => world.addUser({}));
    const group = await world.identity.groups.create(ctx, { name: 'qa' });
    const countNow = async () => (await world.identity.groups.get(ctx, group.id)).memberCount;

    // Act
    const empty = await countNow();
    await world.identity.groups.setMembers(ctx, group.id, { userIds: [u1!, u2!, u3!] });
    const afterSet = await countNow();
    await world.identity.groups.addMember(ctx, group.id, u4!);
    const afterAdd = await countNow();
    await world.identity.groups.removeMember(ctx, group.id, u1!);
    const afterRemove = await countNow();

    // Assert
    expect({ empty, afterSet, afterAdd, afterRemove }).toEqual({
      empty: 0,
      afterSet: 3,
      afterAdd: 4,
      afterRemove: 3,
    });
  });

  it('groups.update returns the real memberCount both when renaming and when nothing changes', async () => {
    // Arrange
    const world = createWorld();
    const admin = world.addUser({ email: 'alice@acme.test', isTenantAdmin: true });
    const ctx = world.ctxFor(admin);
    const userIds = Array.from({ length: 3 }, () => world.addUser({}));
    const group = await world.identity.groups.create(ctx, { name: 'qa' });
    await world.identity.groups.setMembers(ctx, group.id, { userIds });

    // Act
    const renamed = await world.identity.groups.update(ctx, group.id, { name: 'qa-renamed' });
    const noop = await world.identity.groups.update(ctx, group.id, { name: 'qa-renamed' });

    // Assert
    const expected = {
      id: group.id,
      name: 'qa-renamed',
      description: null,
      memberCount: 3,
      createdAt: group.createdAt,
    };
    expect({ renamed, noop }).toEqual({ renamed: expected, noop: expected });
  });

  it('addMember of a user already in the group → ConflictError (409)', async () => {
    // Arrange
    const world = createWorld();
    const admin = world.addUser({ email: 'alice@acme.test', isTenantAdmin: true });
    const ctx = world.ctxFor(admin);
    const bob = world.addUser({ email: 'bob@acme.test' });
    const group = await world.identity.groups.create(ctx, { name: 'qa' });
    await world.identity.groups.addMember(ctx, group.id, bob);

    // Act
    const run = world.identity.groups.addMember(ctx, group.id, bob);

    // Assert
    await expect(run).rejects.toBeInstanceOf(ConflictError);
  });

  it('addMember of a group member who was suspended afterwards → ConflictError (409 already-in-group before 422 eligibility)', async () => {
    // Arrange — askıya alma grup üyeliğini silmez (mevcut olan kalır)
    const world = createWorld();
    const admin = world.addUser({ email: 'alice@acme.test', isTenantAdmin: true });
    const ctx = world.ctxFor(admin);
    const bob = world.addUser({ email: 'bob@acme.test' });
    const group = await world.identity.groups.create(ctx, { name: 'qa' });
    await world.identity.groups.addMember(ctx, group.id, bob);
    await world.identity.members.update(ctx, bob, { status: 'suspended' });

    // Act
    const run = world.identity.groups.addMember(ctx, group.id, bob);

    // Assert
    await expect(run).rejects.toBeInstanceOf(ConflictError);
  });

  // NotFoundError'da `details` yok; iki 404'ü ayıran tek şey HTTP gövdesine giden mesaj ("HTTP yanıtları değişmez").
  it('removeMember of a tenant member who is not in the group → NotFoundError "Group member not found"', async () => {
    // Arrange
    const world = createWorld();
    const admin = world.addUser({ email: 'alice@acme.test', isTenantAdmin: true });
    const ctx = world.ctxFor(admin);
    const bob = world.addUser({ email: 'bob@acme.test' });
    const group = await world.identity.groups.create(ctx, { name: 'qa' });

    // Act
    const error = await rejectionOf(world.identity.groups.removeMember(ctx, group.id, bob));

    // Assert
    expect(error).toBeInstanceOf(NotFoundError);
    expect((error as NotFoundError).message).toBe('Group member not found');
  });

  it.each<[string, 'removeMember' | 'addMember', 'active' | 'suspended']>([
    ['removeMember of a non-member', 'removeMember', 'active'],
    ['addMember of a suspended member (would be 422)', 'addMember', 'suspended'],
  ])(
    '%s on a group that does not exist → NotFoundError "Group not found" (group lookup first)',
    async (_label, command, status) => {
      // Arrange
      const world = createWorld();
      const admin = world.addUser({ email: 'alice@acme.test', isTenantAdmin: true });
      const ctx = world.ctxFor(admin);
      const bob = world.addUser({ email: 'bob@acme.test', status });
      const missingGroupId = uuidv7();

      // Act
      const error = await rejectionOf(world.identity.groups[command](ctx, missingGroupId, bob));

      // Assert
      expect(error).toBeInstanceOf(NotFoundError);
      expect((error as NotFoundError).message).toBe('Group not found');
    },
  );

  it('addMember of an eligible user to a group at GROUP_LIMITS.membersPerGroup members → ValidationError (capacity)', async () => {
    // Arrange
    const world = createWorld();
    const admin = world.addUser({ email: 'alice@acme.test', isTenantAdmin: true });
    const ctx = world.ctxFor(admin);
    const newcomer = world.addUser({ email: 'bob@acme.test' });
    const group = await world.identity.groups.create(ctx, { name: 'qa' });
    fillGroup(world, group.id, GROUP_LIMITS.membersPerGroup);

    // Act
    const error = await rejectionOf(world.identity.groups.addMember(ctx, group.id, newcomer));

    // Assert
    expect(error).toBeInstanceOf(ValidationError);
    expect((error as ValidationError).issues).toEqual(capacityIssues());
  });

  it('addMember to a group one below GROUP_LIMITS.membersPerGroup succeeds and get reports memberCount at the limit', async () => {
    // Arrange
    const world = createWorld();
    const admin = world.addUser({ email: 'alice@acme.test', isTenantAdmin: true });
    const ctx = world.ctxFor(admin);
    const newcomer = world.addUser({ email: 'bob@acme.test' });
    const group = await world.identity.groups.create(ctx, { name: 'qa' });
    fillGroup(world, group.id, GROUP_LIMITS.membersPerGroup - 1);

    // Act
    await world.identity.groups.addMember(ctx, group.id, newcomer);

    // Assert
    expect((await world.identity.groups.get(ctx, group.id)).memberCount).toBe(
      GROUP_LIMITS.membersPerGroup,
    );
  });

  it('addMember of an existing member to a full group → ConflictError (409 before 422 capacity)', async () => {
    // Arrange
    const world = createWorld();
    const admin = world.addUser({ email: 'alice@acme.test', isTenantAdmin: true });
    const ctx = world.ctxFor(admin);
    const bob = world.addUser({ email: 'bob@acme.test' });
    const group = await world.identity.groups.create(ctx, { name: 'qa' });
    await world.identity.groups.addMember(ctx, group.id, bob);
    fillGroup(world, group.id, GROUP_LIMITS.membersPerGroup - 1);

    // Act
    const run = world.identity.groups.addMember(ctx, group.id, bob);

    // Assert
    await expect(run).rejects.toBeInstanceOf(ConflictError);
  });

  it('addMember of a suspended non-member to a full group → capacity ValidationError, not the eligibility one (capacity first)', async () => {
    // Arrange
    const world = createWorld();
    const admin = world.addUser({ email: 'alice@acme.test', isTenantAdmin: true });
    const ctx = world.ctxFor(admin);
    const frank = world.addUser({ email: 'frank@acme.test', status: 'suspended' });
    const group = await world.identity.groups.create(ctx, { name: 'qa' });
    fillGroup(world, group.id, GROUP_LIMITS.membersPerGroup);

    // Act
    const error = await rejectionOf(world.identity.groups.addMember(ctx, group.id, frank));

    // Assert
    expect(error).toBeInstanceOf(ValidationError);
    expect((error as ValidationError).issues).toEqual(capacityIssues());
  });
});
