import { ConflictError, NotFoundError, ValidationError } from '@orbit/core';
import { IDENTITY_EVENTS } from '@orbit/contracts';
import type { DbConnection } from '@orbit/db';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { GROUP_LIMITS, assertGroupMemberCapacity } from '../../src/domain/group.js';
import { commandCtx, type CommandCtx, type IdentityModule } from '../../src/index.js';
import { createHarness, type Harness } from './harness.js';
import {
  adminRc,
  bulkMemberships,
  bulkUsers,
  cleanupTenant,
  deleteUsers,
  createGate,
  createRaceDb,
  pauseAfter,
  settledOrLockWait,
  untilPaused,
  type Gate,
  type Observation,
  type PausePoint,
} from './race-kit.js';

/**
 * A7b — grup üyeliği yazımları ↔ grup/üye silme ve kapasite yarışları (gerçek Postgres, `orbit_app`, iki oturum).
 * Kapı: A komutu gerçek Drizzle repository'nin bir adımından SONRA durur (`pauseAfter`); B ayrı havuzda başlar; B ya
 * biter ya kilitte beklerken görülür (koşul yoklaması, sleep yok); sonra A bırakılır. Her iki sonuç da (bugün / düzeltme
 * sonrası) deterministiktir — kapı noktası sırayı sabitler.
 *
 *  - BG-77: kapasite sayımı → yazma kilitsiz; düzeltme `requireGroup` = groups FOR NO KEY UPDATE.
 *  - BL-198 (a) E4c: `deleteGroup`'un üye okuması kilitsiz → eşzamanlı eklenen üye `group.deleted`'ta yok (CASCADE ile
 *    sessizce düşer); düzeltme deleteGroup FOR UPDATE.
 *  - BL-198 (b) E5-C: `removeMember`'ın `groupIdsOf`'u kilitsiz → eşzamanlı eklendiği grup için `group_members.changed`
 *    yok; düzeltme `members.find(…, { lock: 'update' })` groupIdsOf'tan önce + assertEligible KS.
 *  - E4d: grup okunduktan sonra silinirse `addMembers` sessiz döner → 204 + sahte `group_members.changed`.
 * Outbox gerçeği migrator (`h.truth`) ile okunur.
 */
const LIMIT = GROUP_LIMITS.membersPerGroup;

let h: Harness;
let race: DbConnection;
/** BG-77 dolgusu: LIMIT + 1 global kullanıcı, dosya başına bir kez (salt-okunur; üyelikler test başına kendi tenant'ında). */
let fill: string[] = [];
let fillSet: ReadonlySet<string> = new Set();
const tenants: string[] = [];
const removedUsers: string[] = [];

beforeAll(async () => {
  h = await createHarness();
  race = createRaceDb();
  fill = await bulkUsers(h.truth, LIMIT + 1);
  fillSet = new Set(fill);
});

afterEach(async () => {
  for (const tenantId of tenants.splice(0)) {
    await cleanupTenant(h.truth, tenantId, {
      extraUserIds: removedUsers.splice(0),
      keepUserIds: fillSet,
    });
  }
});

afterAll(async () => {
  await deleteUsers(h.truth, fill);
  await race.close();
  await h.close();
});

/** Domain'in kapasite reddi (`limit + 1`) — "uygunluk değil kapasite" ayrımı mesaj metni sabitlenmeden. */
function capacityIssues(): ValidationError['issues'] {
  try {
    assertGroupMemberCapacity(LIMIT + 1);
  } catch (error) {
    if (error instanceof ValidationError) return error.issues;
  }
  throw new Error('assertGroupMemberCapacity did not reject limit + 1');
}

function classify(result: PromiseSettledResult<unknown>): string {
  if (result.status === 'fulfilled') return 'ok';
  const error: unknown = result.reason;
  if (error instanceof NotFoundError) return 'not-found';
  if (error instanceof ConflictError) return 'conflict';
  if (error instanceof ValidationError) {
    return JSON.stringify(error.issues) === JSON.stringify(capacityIssues())
      ? 'capacity'
      : 'ineligible';
  }
  return `unexpected ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`;
}

type Command<T> = (identity: IdentityModule, ctx: CommandCtx) => Promise<T>;

interface Arena {
  tenantId: string;
  /** Komutu tenant admin bağlamıyla `db`'nin kendi tenant tx'inde koşar (varsayılan modül: harness'ınki). */
  run<T>(db: DbConnection, command: Command<T>, identity?: IdentityModule): Promise<T>;
}

async function arena(): Promise<Arena> {
  const t = await h.createTenant();
  tenants.push(t.tenantId);
  const rc = adminRc(t.tenantId, t.adminUserId);
  return {
    tenantId: t.tenantId,
    run: (db, command, identity = h.identity) =>
      db.tenant(t.tenantId, (tx) => command(identity, commandCtx(rc, tx))),
  };
}

async function invite(a: Arena, label: string): Promise<string> {
  const dto = await a.run(h.db, (identity, ctx) =>
    identity.members.invite(ctx, { email: `${label}-${a.tenantId.slice(-8)}@example.test` }),
  );
  removedUsers.push(dto.user.id);
  return dto.user.id;
}

async function createGroup(a: Arena, name: string, members: string[] = []): Promise<string> {
  const dto = await a.run(h.db, (identity, ctx) => identity.groups.create(ctx, { name }));
  if (members.length > 0) {
    await a.run(h.db, (identity, ctx) =>
      identity.groups.setMembers(ctx, dto.id, { userIds: members }),
    );
  }
  return dto.id;
}

/** A: kapılı modül örneği (gerçek Drizzle repository, `point`'ten sonra durur). */
function gatedIdentity(point: PausePoint, gate: Gate): IdentityModule {
  return h.buildIdentity({ repo: pauseAfter(h.repo, point, gate) }).identity;
}

/**
 * A'yı (harness havuzu) kapıya kadar koşar, B'yi (ayrı havuz) başlatır, B bitene ya da kilitte görülene kadar bekler, A'yı
 * bırakır; iki sonucu sınıflandırır.
 */
async function race2(
  a: Arena,
  first: { point: PausePoint; command: Command<unknown> },
  second: Command<unknown>,
): Promise<{ first: string; second: string; seen: Observation['kind'] }> {
  const gate = createGate();
  const runA = a.run(h.db, first.command, gatedIdentity(first.point, gate));
  await untilPaused(gate, runA);
  const runB = a.run(race, second);
  let seen: Observation;
  try {
    seen = await settledOrLockWait(h.db.sql, runB);
  } finally {
    gate.release();
  }
  const [ra, rb] = await Promise.allSettled([runA, runB]);
  return { first: classify(ra), second: classify(rb), seen: seen.kind };
}

async function groupSize(tenantId: string, groupId: string): Promise<number> {
  const [row] = await h.truth<{ n: number }[]>`
    SELECT count(*)::int AS n FROM group_members WHERE tenant_id = ${tenantId} AND group_id = ${groupId}`;
  return row?.n ?? 0;
}

async function inGroup(tenantId: string, groupId: string, userId: string): Promise<boolean> {
  const rows = await h.truth`
    SELECT 1 FROM group_members WHERE tenant_id = ${tenantId} AND group_id = ${groupId} AND user_id = ${userId}`;
  return rows.length === 1;
}

/** Outbox'taki `group.deleted` payload'u (tek silme). */
async function groupDeletedPayload(
  tenantId: string,
  groupId: string,
): Promise<{ memberIds: string[]; bulk: boolean } | undefined> {
  const events = await h.outboxEvents(tenantId);
  const deleted = events.find(
    (e) =>
      e.event_type === IDENTITY_EVENTS.groupDeleted &&
      (e.payload as { groupId: string }).groupId === groupId,
  );
  return deleted?.payload as { memberIds: string[]; bulk: boolean } | undefined;
}

/** `user`'ı `removed` listesinde taşıyan `group_members.changed` event'lerinin grup id'leri (outbox sırası). */
async function removalEventGroups(tenantId: string, userId: string): Promise<string[]> {
  const events = await h.outboxEvents(tenantId);
  return events
    .filter((e) => e.event_type === IDENTITY_EVENTS.groupMembersChanged)
    .map((e) => e.payload as { groupId: string; removed: string[] })
    .filter((p) => p.removed.includes(userId))
    .map((p) => p.groupId);
}

const sorted = (ids: readonly string[]) => [...ids].sort();

describe('BG-77: group capacity under concurrent additions (groups FOR NO KEY UPDATE serializes the count)', () => {
  it(`two concurrent addGroupMember on a group at ${LIMIT - 1}/${LIMIT} (A paused after counting): one succeeds, the other gets 422 capacity, the group ends at ${LIMIT}`, async () => {
    // Arrange — 10 001 aktif üye; ilk 9 999'u grupta (migrator toplu tohum; Act orbit_app)
    const a = await arena();
    const groupId = await createGroup(a, 'big');
    await bulkMemberships(h.truth, {
      tenantId: a.tenantId,
      userIds: fill,
      inGroup: groupId,
      inGroupCount: LIMIT - 1,
    });
    const [x, y] = [fill[LIMIT - 1]!, fill[LIMIT]!];

    // Act
    const r = await race2(
      a,
      {
        point: 'groups.memberCount',
        command: (identity, ctx) => identity.groups.addMember(ctx, groupId, x),
      },
      (identity, ctx) => identity.groups.addMember(ctx, groupId, y),
    );

    // Assert — B'nin gözlenen hâli teşhis için mesajda
    expect(
      { outcomes: sorted([r.first, r.second]), size: await groupSize(a.tenantId, groupId) },
      `B: ${r.seen} · A: ${r.first} · B: ${r.second}`,
    ).toEqual({ outcomes: ['capacity', 'ok'], size: LIMIT });
  }, 60_000);

  // `setGroupMembers` tam kümeyi ≤ 10 000 doğrular → tek başına limiti aşamaz; aşım bir set + add çiftiyle olur: set eski
  // kümeyle diff alıp yazarken eşzamanlı add sayımı geçer
  it(`setGroupMembers (A, ${LIMIT - 1} kept + y, paused after reading members) ∥ addGroupMember(x) (B): set succeeds, add gets 422 capacity, the group is exactly A's ${LIMIT}`, async () => {
    // Arrange
    const a = await arena();
    const groupId = await createGroup(a, 'big');
    await bulkMemberships(h.truth, {
      tenantId: a.tenantId,
      userIds: fill,
      inGroup: groupId,
      inGroupCount: LIMIT - 1,
    });
    const kept = fill.slice(0, LIMIT - 1);
    const [x, y] = [fill[LIMIT - 1]!, fill[LIMIT]!];

    // Act
    const r = await race2(
      a,
      {
        point: 'groups.memberIds',
        command: (identity, ctx) =>
          identity.groups.setMembers(ctx, groupId, { userIds: [...kept, y] }),
      },
      (identity, ctx) => identity.groups.addMember(ctx, groupId, x),
    );

    // Assert
    expect(
      {
        set: r.first,
        add: r.second,
        size: await groupSize(a.tenantId, groupId),
        xIn: await inGroup(a.tenantId, groupId, x),
        yIn: await inGroup(a.tenantId, groupId, y),
      },
      `B: ${r.seen}`,
    ).toEqual({ set: 'ok', add: 'capacity', size: LIMIT, xIn: false, yIn: true });
  }, 60_000);
});

describe('BL-198 (a): deleteGroup ∥ addGroupMember — group.deleted lists every member the delete removed', () => {
  it('deleteGroup paused after reading member ids (A) ∥ addGroupMember(c) (B): B gets 404 and group.deleted lists exactly the members it removed', async () => {
    // Arrange
    const a = await arena();
    const [m1, m2, c] = [await invite(a, 'm1'), await invite(a, 'm2'), await invite(a, 'c')];
    const groupId = await createGroup(a, 'qa', [m1, m2]);

    // Act
    const r = await race2(
      a,
      {
        point: 'groups.memberIds',
        command: (identity, ctx) => identity.groups.delete(ctx, groupId),
      },
      (identity, ctx) => identity.groups.addMember(ctx, groupId, c),
    );

    // Assert — bugün: B 'ok' (c eklendi, sonra CASCADE ile sessizce düştü), group.deleted [m1, m2] → c izsiz
    expect(
      {
        delete: r.first,
        add: r.second,
        memberIds: (await groupDeletedPayload(a.tenantId, groupId))?.memberIds,
      },
      `B: ${r.seen}`,
    ).toEqual({ delete: 'ok', add: 'not-found', memberIds: sorted([m1, m2]) });
  });

  it('addGroupMember(c) paused after inserting (A, uncommitted) ∥ deleteGroup (B): both succeed and group.deleted.memberIds includes c', async () => {
    // Arrange
    const a = await arena();
    const [m1, m2, c] = [await invite(a, 'm1'), await invite(a, 'm2'), await invite(a, 'c')];
    const groupId = await createGroup(a, 'qa', [m1, m2]);

    // Act
    const r = await race2(
      a,
      {
        point: 'groups.addMembers',
        command: (identity, ctx) => identity.groups.addMember(ctx, groupId, c),
      },
      (identity, ctx) => identity.groups.delete(ctx, groupId),
    );

    // Assert — bugün: B'nin üye okuması c'yi görmez (commit'lenmemiş), DELETE A'nın FK kilidini bekler, CASCADE c'yi düşürür
    expect(
      {
        add: r.first,
        delete: r.second,
        memberIds: (await groupDeletedPayload(a.tenantId, groupId))?.memberIds,
      },
      `B: ${r.seen}`,
    ).toEqual({ add: 'ok', delete: 'ok', memberIds: sorted([m1, m2, c]) });
  });
});

describe('BL-198 (b): removeMember ∥ addGroupMember — removal events cover every group the user is dropped from', () => {
  it('removeMember(u) paused after listing its groups (A) ∥ addGroupMember(g, u) (B): B gets 422 (not a member) and u is in no group', async () => {
    // Arrange
    const a = await arena();
    const u = await invite(a, 'u');
    const groupId = await createGroup(a, 'qa');

    // Act
    const r = await race2(
      a,
      { point: 'groups.groupIdsOf', command: (identity, ctx) => identity.members.remove(ctx, u) },
      (identity, ctx) => identity.groups.addMember(ctx, groupId, u),
    );

    // Assert — bugün: B 'ok' (u gruba girdi), A'nın listesi boştu → g için removal event yok, CASCADE sessiz
    expect(
      {
        remove: r.first,
        add: r.second,
        removalEvents: await removalEventGroups(a.tenantId, u),
        size: await groupSize(a.tenantId, groupId),
      },
      `B: ${r.seen}`,
    ).toEqual({ remove: 'ok', add: 'ineligible', removalEvents: [], size: 0 });
  });

  it('addGroupMember(g, u) paused after inserting (A, uncommitted) ∥ removeMember(u) (B): both succeed and removeMember publishes group_members.changed { groupId: g, removed: [u] }', async () => {
    // Arrange
    const a = await arena();
    const u = await invite(a, 'u');
    const groupId = await createGroup(a, 'qa');

    // Act
    const r = await race2(
      a,
      {
        point: 'groups.addMembers',
        command: (identity, ctx) => identity.groups.addMember(ctx, groupId, u),
      },
      (identity, ctx) => identity.members.remove(ctx, u),
    );

    // Assert — bugün: B'nin groupIdsOf'u commit'lenmemiş satırı görmez → g için event yok; DELETE FK kilidini bekleyip CASCADE'ler
    expect(
      {
        add: r.first,
        remove: r.second,
        removalEvents: await removalEventGroups(a.tenantId, u),
        size: await groupSize(a.tenantId, groupId),
      },
      `B: ${r.seen}`,
    ).toEqual({ add: 'ok', remove: 'ok', removalEvents: [groupId], size: 0 });
  });
});

describe('E4d: adding to a group that is deleted concurrently never yields 204 with a phantom group_members.changed', () => {
  it('addGroupMember(c) paused after reading the group (A) ∥ deleteGroup (B): the add is real — it succeeds and group.deleted lists c', async () => {
    // Arrange
    const a = await arena();
    const [m1, c] = [await invite(a, 'm1'), await invite(a, 'c')];
    const groupId = await createGroup(a, 'qa', [m1]);

    // Act
    const r = await race2(
      a,
      {
        point: 'groups.findById',
        command: (identity, ctx) => identity.groups.addMember(ctx, groupId, c),
      },
      (identity, ctx) => identity.groups.delete(ctx, groupId),
    );

    // Assert — bugün: B önce siler ve commit'ler; A'nın addMembers'ı grubu bulamayıp sessiz döner → 204 +
    // group_members.changed{added:[c]} ama c hiç eklenmedi ve group.deleted'ta yok (sahte event)
    expect(
      {
        add: r.first,
        delete: r.second,
        memberIds: (await groupDeletedPayload(a.tenantId, groupId))?.memberIds,
      },
      `B: ${r.seen}`,
    ).toEqual({ add: 'ok', delete: 'ok', memberIds: sorted([m1, c]) });
  });
});
