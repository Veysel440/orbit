import type { DbConnection, TenantTx } from '@orbit/db';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { commandCtx } from '../../src/index.js';
import { createHarness, type Harness } from './harness.js';
import {
  adminRc,
  backendPid,
  cleanupTenant,
  createGate,
  createRaceDb,
  settledOrLockWait,
  untilPaused,
  type Observation,
} from './race-kit.js';

/**
 * A7b — satır kilidi sözleşmesi (gerçek Postgres, iki oturum, kapılı; sleep yok). Oturum A (harness havuzu) bir okuma
 * yapar ve tx'i açık tutar; oturum B (ayrı havuz, `RACE_APP`) çakışan yazımı dener. B'nin ya bittiği ya da kilitte
 * beklediği (`pg_blocking_pids`'te A'nın pid'i) koşul yoklamasıyla görülür; sonra A bırakılır.
 *
 * Kanonik kilitler (scratchpad a7b-spec.md): KS = FOR KEY SHARE (authz'nin aktör/grantee sabitlemesi), NKU = FOR NO KEY
 * UPDATE (grup kapasitesi), FU = FOR UPDATE (silme). KS ↔ DELETE çakışır; KS ↔ anahtar dışı UPDATE uyumlu; NKU ↔ FK
 * kontrolünün KS'i uyumlu; FU ↔ KS çakışır.
 * Bugün KIRMIZI: `getMemberships` / `groupsExist` yok, repository `lock` seçeneğini yok sayar (kilit alınmaz).
 */
let h: Harness;
let race: DbConnection;
const tenants: string[] = [];
const removedUsers: string[] = [];

beforeAll(async () => {
  h = await createHarness();
  race = createRaceDb();
});

afterEach(async () => {
  for (const tenantId of tenants.splice(0)) {
    await cleanupTenant(h.truth, tenantId, { extraUserIds: removedUsers.splice(0) });
  }
});

afterAll(async () => {
  await race.close();
  await h.close();
});

interface Arena {
  tenantId: string;
  admin: string;
  user: string;
  group: string;
}

/** Taze tenant + davetli üye + boş grup (komutlarla, orbit_app). */
async function arena(): Promise<Arena> {
  const t = await h.createTenant();
  tenants.push(t.tenantId);
  const rc = adminRc(t.tenantId, t.adminUserId);
  const invited = await h.db.tenant(t.tenantId, (tx) =>
    h.identity.members.invite(commandCtx(rc, tx), { email: `u-${t.slug}@example.test` }),
  );
  removedUsers.push(invited.user.id);
  const group = await h.db.tenant(t.tenantId, (tx) =>
    h.identity.groups.create(commandCtx(rc, tx), { name: 'locked' }),
  );
  return { tenantId: t.tenantId, admin: t.adminUserId, user: invited.user.id, group: group.id };
}

interface Held<T> {
  run: Promise<T>;
  pid: number;
  release(): void;
}

/** Oturum A: `step`'i koşar, tx'i açık tutar (kilitler duruyor); `release` ile commit. */
async function holdInA<T>(tenantId: string, step: (tx: TenantTx) => Promise<T>): Promise<Held<T>> {
  const gate = createGate();
  let pid = 0;
  const run = h.db.tenant(tenantId, async (tx) => {
    pid = await backendPid(tx);
    const result = await step(tx);
    await gate.pause();
    return result;
  });
  await untilPaused(gate, run);
  return { run, pid, release: gate.release };
}

/** Oturum B'yi başlatır, bittiğini ya da beklediğini gözler, A'yı her durumda bırakır; iki sonucu döner. */
async function contend<A, B>(
  held: Held<A>,
  tenantId: string,
  step: (tx: TenantTx) => Promise<B>,
): Promise<{ seen: { kind: Observation['kind']; blockedByA: boolean }; a: A; b: B }> {
  const b = race.tenant(tenantId, step);
  let seen: Observation;
  try {
    seen = await settledOrLockWait(h.db.sql, b);
  } finally {
    held.release();
  }
  const [a, bResult] = await Promise.all([held.run, b]);
  return {
    seen: {
      kind: seen.kind,
      blockedByA: seen.kind === 'waiting' && seen.blockers.includes(held.pid),
    },
    a,
    b: bResult,
  };
}

const WAITED_ON_A = { kind: 'waiting', blockedByA: true } as const;
const DID_NOT_WAIT = { kind: 'settled', blockedByA: false } as const;

describe("IdentityReadPort { lock: 'key_share' } pins the rows it returns (A7b KS contract)", () => {
  it('getMemberships([u], key_share) held in A blocks a DELETE of u in B (A is the blocker); after A commits the DELETE goes through', async () => {
    // Arrange
    const x = await arena();
    const held = await holdInA(x.tenantId, (tx) =>
      h.identity.readPort.getMemberships(tx, [x.user], { lock: 'key_share' }),
    );

    // Act
    const r = await contend(held, x.tenantId, (tx) => h.repo.members.delete(tx, x.user));

    // Assert
    expect({ seen: r.seen, read: [...r.a.keys()], deleted: r.b }).toEqual({
      seen: WAITED_ON_A,
      read: [x.user],
      deleted: true,
    });
  });

  it('getMemberships([u]) without a lock does not block a DELETE of u in B', async () => {
    // Arrange
    const x = await arena();
    const held = await holdInA(x.tenantId, (tx) =>
      h.identity.readPort.getMemberships(tx, [x.user]),
    );

    // Act
    const r = await contend(held, x.tenantId, (tx) => h.repo.members.delete(tx, x.user));

    // Assert
    expect({ seen: r.seen, read: [...r.a.keys()], deleted: r.b }).toEqual({
      seen: DID_NOT_WAIT,
      read: [x.user],
      deleted: true,
    });
  });

  it('groupsExist([g], key_share) held in A blocks a DELETE of the group in B; after A commits the DELETE goes through', async () => {
    // Arrange
    const x = await arena();
    const held = await holdInA(x.tenantId, (tx) =>
      h.identity.readPort.groupsExist(tx, [x.group], { lock: 'key_share' }),
    );

    // Act
    const r = await contend(held, x.tenantId, (tx) => h.repo.groups.delete(tx, x.group));

    // Assert
    expect({ seen: r.seen, read: [...r.a], deleted: r.b }).toEqual({
      seen: WAITED_ON_A,
      read: [x.group],
      deleted: true,
    });
  });

  it('groupsExist([g]) without a lock does not block a DELETE of the group in B', async () => {
    // Arrange
    const x = await arena();
    const held = await holdInA(x.tenantId, (tx) => h.identity.readPort.groupsExist(tx, [x.group]));

    // Act
    const r = await contend(held, x.tenantId, (tx) => h.repo.groups.delete(tx, x.group));

    // Assert
    expect({ seen: r.seen, read: [...r.a], deleted: r.b }).toEqual({
      seen: DID_NOT_WAIT,
      read: [x.group],
      deleted: true,
    });
  });

  it('getMemberships([u], key_share) is compatible with a status UPDATE of u (updateMember): B does not wait', async () => {
    // Arrange
    const x = await arena();
    const at = h.clock.now();
    const held = await holdInA(x.tenantId, (tx) =>
      h.identity.readPort.getMemberships(tx, [x.user], { lock: 'key_share' }),
    );

    // Act
    const r = await contend(held, x.tenantId, (tx) =>
      h.repo.members.update(tx, x.user, { status: 'suspended', suspendedAt: at, updatedAt: at }),
    );

    // Assert
    expect({ seen: r.seen, read: [...r.a.keys()], status: r.b?.status }).toEqual({
      seen: DID_NOT_WAIT,
      read: [x.user],
      status: 'suspended',
    });
  });

  it('a key-share getMemberships that waits on an uncommitted DELETE of u returns no row once that DELETE commits', async () => {
    // Arrange — A siler ve tutar; B (ayrı havuz) kilitli okumayı dener
    const x = await arena();
    const held = await holdInA(x.tenantId, (tx) => h.repo.members.delete(tx, x.user));

    // Act
    const r = await contend(held, x.tenantId, (tx) =>
      h.identity.readPort.getMemberships(tx, [x.user], { lock: 'key_share' }),
    );

    // Assert
    expect({ seen: r.seen, deleted: r.a, read: r.b }).toEqual({
      seen: WAITED_ON_A,
      deleted: true,
      read: new Map(),
    });
  });
});

describe('repository lock modes (A7b): members.find FOR UPDATE OF tenant_members, groups.findById NKU / FU', () => {
  it("members.find(u, { lock: 'update' }) held in A blocks a DELETE of u in B", async () => {
    // Arrange
    const x = await arena();
    const held = await holdInA(x.tenantId, (tx) =>
      h.repo.members.find(tx, x.user, { lock: 'update' }),
    );

    // Act
    const r = await contend(held, x.tenantId, (tx) => h.repo.members.delete(tx, x.user));

    // Assert
    expect({ seen: r.seen, found: r.a?.userId, deleted: r.b }).toEqual({
      seen: WAITED_ON_A,
      found: x.user,
      deleted: true,
    });
  });

  // yeşil kilit (bugün de): FOR UPDATE join'in users satırını kilitlememeli (OF tenant_members) — global satır, login yazar
  it("members.find(u, { lock: 'update' }) does not lock the joined users row: a users UPDATE in B does not wait", async () => {
    // Arrange
    const x = await arena();
    const at = h.clock.now();
    const held = await holdInA(x.tenantId, (tx) =>
      h.repo.members.find(tx, x.user, { lock: 'update' }),
    );

    // Act
    const r = await contend(held, x.tenantId, (tx) =>
      h.repo.users.update(tx, x.user, { name: 'Renamed', updatedAt: at }),
    );

    // Assert
    expect({ seen: r.seen, name: r.b?.name }).toEqual({ seen: DID_NOT_WAIT, name: 'Renamed' });
  });

  it("groups.findById(g, { lock: 'no_key_update' }) held in A blocks a second no_key_update read of g in B (capacity count serialized)", async () => {
    // Arrange
    const x = await arena();
    const held = await holdInA(x.tenantId, (tx) =>
      h.repo.groups.findById(tx, x.group, { lock: 'no_key_update' }),
    );

    // Act
    const r = await contend(held, x.tenantId, (tx) =>
      h.repo.groups.findById(tx, x.group, { lock: 'no_key_update' }),
    );

    // Assert
    expect({ seen: r.seen, b: r.b?.id }).toEqual({ seen: WAITED_ON_A, b: x.group });
  });

  it("groups.findById(g, { lock: 'no_key_update' }) is compatible with a key-share groupsExist in B (authz grantee pinning does not wait)", async () => {
    // Arrange
    const x = await arena();
    const held = await holdInA(x.tenantId, (tx) =>
      h.repo.groups.findById(tx, x.group, { lock: 'no_key_update' }),
    );

    // Act
    const r = await contend(held, x.tenantId, (tx) =>
      h.identity.readPort.groupsExist(tx, [x.group], { lock: 'key_share' }),
    );

    // Assert
    expect({ seen: r.seen, b: [...r.b] }).toEqual({ seen: DID_NOT_WAIT, b: [x.group] });
  });

  // yeşil kilit (bugün de): NKU, başka tx'in group_members INSERT'inin FK kontrolünü (KS) bloklamaz — FOR UPDATE olsa bloklardı
  it("groups.findById(g, { lock: 'no_key_update' }) does not block a group_members INSERT into g in B (FK key-share check)", async () => {
    // Arrange
    const x = await arena();
    const held = await holdInA(x.tenantId, (tx) =>
      h.repo.groups.findById(tx, x.group, { lock: 'no_key_update' }),
    );

    // Act
    const r = await contend(held, x.tenantId, (tx) =>
      h.repo.groups.addMembers(tx, x.group, [x.user], null, h.clock.now()),
    );

    // Assert
    expect({ seen: r.seen, members: await groupMemberIds(x.tenantId, x.group) }).toEqual({
      seen: DID_NOT_WAIT,
      members: [x.user],
    });
  });

  it("groups.findById(g, { lock: 'update' }) held in A blocks a key-share groupsExist of g in B (deleteGroup pins out new grantees)", async () => {
    // Arrange
    const x = await arena();
    const held = await holdInA(x.tenantId, (tx) =>
      h.repo.groups.findById(tx, x.group, { lock: 'update' }),
    );

    // Act
    const r = await contend(held, x.tenantId, (tx) =>
      h.identity.readPort.groupsExist(tx, [x.group], { lock: 'key_share' }),
    );

    // Assert
    expect({ seen: r.seen, b: [...r.b] }).toEqual({ seen: WAITED_ON_A, b: [x.group] });
  });
});

async function groupMemberIds(tenantId: string, groupId: string): Promise<string[]> {
  const rows = await h.truth<{ user_id: string }[]>`
    SELECT user_id FROM group_members WHERE tenant_id = ${tenantId} AND group_id = ${groupId} ORDER BY user_id`;
  return rows.map((row) => row.user_id);
}
