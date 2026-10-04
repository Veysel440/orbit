import { ValidationError } from '@orbit/core';
import { describe, expect, it } from 'vitest';

import { createHarness, type Harness } from '../helpers.js';

/**
 * A7b · S4 (a7b-spec "schemes.create copyFrom"): kopyanın kaynağındaki grant'lerin grantee'leri (rol / grup / kullanıcı)
 * KEY SHARE ile sabitlenir; artık var olmayan bir grantee varsa kopya YETİM grant çoğaltmaz → 422, `path:
 * 'copyFromSchemeId'`, mesajda eksik grantee'ler; hiçbir şema/grant/event yazılmaz. Bugün kalıntı aynen kopyalanıyor.
 * Dünya: Locked → project_role DEV/ADM, user erin (worklog.add), group qa (sprint.manage).
 */
const GONE_ROLE = '0199c0de-0000-7000-8000-00000000dead';

async function rejection(run: Promise<unknown>): Promise<unknown> {
  return run.then(
    () => null,
    (error: unknown) => error,
  );
}

/** Kaynak şemada artık var olmayan role verilmiş grant (BG-41/66 yarışının kalıntısı). */
function plantOrphanRoleGrant(h: Harness): void {
  const id = '0199c0de-0000-7000-8000-0000000000aa';
  h.store.grants.set(id, {
    tenantId: h.world.tenantId,
    id,
    schemeId: h.world.schemes.Locked.id,
    permission: 'issue.delete',
    granteeType: 'project_role',
    granteeId: GONE_ROLE,
    condition: [],
    createdAt: new Date('2026-09-15T00:00:00.000Z'),
    createdBy: null,
  });
}

const removeGroup = (h: Harness, groupId: string) =>
  h.identityState.groups.delete(`${h.world.tenantId}:${groupId}`);
const removeMember = (h: Harness, userId: string) =>
  h.identityState.members.delete(`${h.world.tenantId}:${userId}`);

/** Yazım izi: şema/grant sayısı + outbox. */
const footprint = (h: Harness) => ({
  schemes: h.store.schemes.size,
  grants: h.store.grants.size,
  events: h.outbox.events.length,
});

function copy(h: Harness): Promise<unknown> {
  return h.authz.schemes.create(h.cmd(h.actor('alice')), {
    name: 'Locked copy',
    copyFromSchemeId: h.world.schemes.Locked.id,
  });
}

/** 422'nin tek issue'su: alan + mesajda beklenen id'ler (mesaj metni değil, id listesi kontrol edilir). */
function missingListed(error: unknown, ids: readonly string[]) {
  const issues = error instanceof ValidationError ? error.issues : [];
  return {
    validation: error instanceof ValidationError,
    paths: issues.map((issue) => issue.path),
    unlisted: ids.filter((id) => !(issues[0]?.message.toLowerCase() ?? '').includes(id)),
  };
}

describe('schemes.create copyFrom refuses to copy grants whose grantee no longer exists (S4)', () => {
  it('a source grant to a deleted project role → 422 on copyFromSchemeId naming the role; no scheme, grant or event is written', async () => {
    // Arrange
    const h = createHarness();
    plantOrphanRoleGrant(h);
    const before = footprint(h);

    // Act
    const error = await rejection(copy(h));

    // Assert
    expect(missingListed(error, [GONE_ROLE])).toEqual({
      validation: true,
      paths: ['copyFromSchemeId'],
      unlisted: [],
    });
    expect(footprint(h)).toEqual(before);
  });

  it('a source grant to a deleted group → 422 on copyFromSchemeId naming the group; nothing is written', async () => {
    // Arrange
    const h = createHarness();
    const qa = h.world.groups.qa.id;
    removeGroup(h, qa);
    const before = footprint(h);

    // Act
    const error = await rejection(copy(h));

    // Assert
    expect(missingListed(error, [qa])).toEqual({
      validation: true,
      paths: ['copyFromSchemeId'],
      unlisted: [],
    });
    expect(footprint(h)).toEqual(before);
  });

  it('a source grant to a user who is no longer a tenant member → 422 on copyFromSchemeId naming the user; nothing is written', async () => {
    // Arrange
    const h = createHarness();
    const erin = h.world.users.erin;
    removeMember(h, erin);
    const before = footprint(h);

    // Act
    const error = await rejection(copy(h));

    // Assert
    expect(missingListed(error, [erin])).toEqual({
      validation: true,
      paths: ['copyFromSchemeId'],
      unlisted: [],
    });
    expect(footprint(h)).toEqual(before);
  });

  it('role, group and user grantees all gone → a single 422 listing all three', async () => {
    // Arrange
    const h = createHarness();
    plantOrphanRoleGrant(h);
    removeGroup(h, h.world.groups.qa.id);
    removeMember(h, h.world.users.erin);

    // Act
    const error = await rejection(copy(h));

    // Assert
    expect(missingListed(error, [GONE_ROLE, h.world.groups.qa.id, h.world.users.erin])).toEqual({
      validation: true,
      paths: ['copyFromSchemeId'],
      unlisted: [],
    });
  });
});

/**
 * A7b · BL-200 (security MEDIUM-1): grantee'si yeniden davet edilmiş kullanıcının ÖNCEKİ üyelikten kalan user grant'i
 * (`createdAt < since`, temizlik henüz koşmadı) kalıntıdır. Kopya DB'de yeni damga alır (> since) ve uzlaştırmadan kaçar
 * → kalıcı yetki; bu yüzden 422 (`path: 'copyFromSchemeId'`, mesajda `user:<id> (önceki üyelik)`), hiçbir şey yazılmaz.
 * Sınır `<` (kesin): since'le aynı ms'de ya da sonra verilmiş grant meşrudur ve kopyalanır.
 */
describe('schemes.create copyFrom refuses a user grant left over from a previous membership (BL-200)', () => {
  /** Seed'deki erin → Locked `worklog.add` user grant'i. */
  function erinSourceGrant(h: Harness) {
    const grant = [...h.store.grants.values()].find(
      (g) =>
        g.schemeId === h.world.schemes.Locked.id &&
        g.granteeType === 'user' &&
        g.granteeId === h.world.users.erin,
    );
    if (!grant) throw new Error('seed: erin user grant yok');
    return grant;
  }

  /** erin'in güncel üyeliğinin başlangıcı (yeniden davet anı). */
  function memberSince(h: Harness, since: Date): void {
    const key = `${h.world.tenantId}:${h.world.users.erin}`;
    const member = h.identityState.members.get(key);
    if (!member) throw new Error('seed: erin üye değil');
    h.identityState.members.set(key, { ...member, since });
  }

  /** Yeni şemadaki user grant'leri (kopyalanan). */
  const copiedUserGrants = (h: Harness, schemeId: string) =>
    [...h.store.grants.values()]
      .filter((g) => g.schemeId === schemeId && g.granteeType === 'user')
      .map((g) => ({ permission: g.permission, granteeId: g.granteeId }));

  it("a source user grant created before the grantee's current membership (re-invited, cleanup pending) → 422 on copyFromSchemeId; nothing is written", async () => {
    // Arrange — grant eski üyelikte verildi, erin sonra (1 ms) yeniden davet edildi
    const h = createHarness();
    const erin = h.world.users.erin;
    memberSince(h, new Date(erinSourceGrant(h).createdAt.getTime() + 1));
    const before = footprint(h);

    // Act
    const error = await rejection(copy(h));

    // Assert
    expect(missingListed(error, [`user:${erin} (önceki üyelik)`])).toEqual({
      validation: true,
      paths: ['copyFromSchemeId'],
      unlisted: [],
    });
    expect(footprint(h)).toEqual(before);
  });

  it.each([
    ['at the same millisecond as', 0],
    ['1 ms after', 1],
  ])(
    "a source user grant created %s the grantee's membership start is legitimate and is copied",
    async (_label, grantAfterSinceMs) => {
      // Arrange
      const h = createHarness();
      const erin = h.world.users.erin;
      memberSince(h, new Date(erinSourceGrant(h).createdAt.getTime() - grantAfterSinceMs));

      // Act
      const created = await h.authz.schemes.create(h.cmd(h.actor('alice')), {
        name: 'Locked copy',
        copyFromSchemeId: h.world.schemes.Locked.id,
      });

      // Assert
      expect(copiedUserGrants(h, created.id)).toEqual([
        { permission: 'worklog.add', granteeId: erin },
      ]);
    },
  );
});
