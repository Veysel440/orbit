import { NotFoundError } from '@orbit/core';
import { EVENT_USER_LIST_CAP, IDENTITY_EVENTS } from '@orbit/contracts';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { commandCtx, type CommandCtx } from '../../src/index.js';
import { createHarness, type Harness } from './harness.js';
import { adminRc, bulkMemberships, bulkUsers, cleanupTenant, deleteUsers } from './race-kit.js';

/**
 * A7b · S4 — `deleteGroup` üye listesini `memberIds(…, { limit: EVENT_USER_LIST_CAP + 1 })` ile okur (10 000 id yerine
 * en çok 501); `group.deleted` sınır çifti: 500 üye → tam liste (ORDER BY user_id), 501 → `bulk: true, memberIds: []`.
 * Bu sınır bugün de yeşil (tavan event builder'da) — sınırlı okumaya geçişte davranış değişmemeli. Argüman kilidi unit'te
 * (test/unit/a7b-lock-calls.test.ts). Plan ölçümü (`group_members_pkey`) db-specialist'te; burada assert edilmez.
 *
 * E4d sıralı varyant: silinmiş gruba ekleme 404 ve event yok (bugün de yeşil — kapılı yarış varyantı
 * group-membership.concurrency.test.ts'te).
 */
let h: Harness;
/** CAP + 1 global kullanıcı, dosya başına bir kez (salt-okunur; üyelikler test başına kendi tenant'ında). */
let fill: string[] = [];
let fillSet: ReadonlySet<string> = new Set();
const tenants: string[] = [];

beforeAll(async () => {
  h = await createHarness();
  fill = await bulkUsers(h.truth, EVENT_USER_LIST_CAP + 1);
  fillSet = new Set(fill);
});

afterEach(async () => {
  for (const tenantId of tenants.splice(0)) {
    await cleanupTenant(h.truth, tenantId, { keepUserIds: fillSet });
  }
});

afterAll(async () => {
  await deleteUsers(h.truth, fill);
  await h.close();
});

async function arena() {
  const t = await h.createTenant();
  tenants.push(t.tenantId);
  const rc = adminRc(t.tenantId, t.adminUserId);
  const run = <T>(fn: (ctx: CommandCtx) => Promise<T>) =>
    h.db.tenant(t.tenantId, (tx) => fn(commandCtx(rc, tx)));
  const group = await run((ctx) => h.identity.groups.create(ctx, { name: 'big' }));
  return { tenantId: t.tenantId, groupId: group.id, run };
}

async function deletedPayload(tenantId: string): Promise<unknown> {
  const events = await h.outboxEvents(tenantId);
  return events.find((e) => e.event_type === IDENTITY_EVENTS.groupDeleted)?.payload;
}

describe('S4: group.deleted member list at the EVENT_USER_LIST_CAP boundary (real Postgres)', () => {
  it(`deleting a group with exactly ${EVENT_USER_LIST_CAP} members publishes group.deleted with all ${EVENT_USER_LIST_CAP} ids in user_id order and bulk: false`, async () => {
    // Arrange
    const a = await arena();
    const members = fill.slice(0, EVENT_USER_LIST_CAP);
    await bulkMemberships(h.truth, { tenantId: a.tenantId, userIds: members, inGroup: a.groupId });

    // Act
    await a.run((ctx) => h.identity.groups.delete(ctx, a.groupId));

    // Assert — `bulkUsers` id'leri aynı önek + artan sıra no → üretim sırası = user_id sırası
    expect(await deletedPayload(a.tenantId)).toEqual({
      groupId: a.groupId,
      name: 'big',
      memberIds: members,
      bulk: false,
    });
  });

  it(`deleting a group with ${EVENT_USER_LIST_CAP + 1} members publishes group.deleted with memberIds: [] and bulk: true`, async () => {
    // Arrange
    const a = await arena();
    await bulkMemberships(h.truth, { tenantId: a.tenantId, userIds: fill, inGroup: a.groupId });

    // Act
    await a.run((ctx) => h.identity.groups.delete(ctx, a.groupId));

    // Assert
    expect(await deletedPayload(a.tenantId)).toEqual({
      groupId: a.groupId,
      name: 'big',
      memberIds: [],
      bulk: true,
    });
  });
});

describe('E4d (sequential): adding a member to a deleted group', () => {
  it('addGroupMember after the group was deleted → NotFoundError and no group_members.changed is published', async () => {
    // Arrange
    const a = await arena();
    const [candidate] = fill;
    await bulkMemberships(h.truth, { tenantId: a.tenantId, userIds: [candidate!] });
    await a.run((ctx) => h.identity.groups.delete(ctx, a.groupId));
    const before = (await h.outboxEvents(a.tenantId)).length;

    // Act
    const attempt = a.run((ctx) => h.identity.groups.addMember(ctx, a.groupId, candidate!));

    // Assert
    await expect(attempt).rejects.toBeInstanceOf(NotFoundError);
    expect((await h.outboxEvents(a.tenantId)).slice(before)).toEqual([]);
  });
});
