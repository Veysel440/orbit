import { uuidv7 } from '@orbit/core';
import { drizzleTx, type TenantTx } from '@orbit/db';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { commandCtx, createIdentityReadPort } from '../../src/index.js';
import { createHarness, type Harness } from './harness.js';
import { adminRc, cleanupTenant } from './race-kit.js';

/**
 * A7b · BL-52 — `IdentityReadPort` toplu okuma (gerçek Postgres, `orbit_app` + RLS). Sözleşme (scratchpad a7b-spec.md):
 *  - `getMemberships(tx, ids)` ≡ id başına `getMembership` (toplu ≡ tek tek); Map anahtarı DB'nin kanonik küçük harf id'si.
 *  - `getMembership` KİLİTSİZ, users join'siz (`states([id])`), `since` = `tenant_members.created_at` taşır.
 *  - `groupsExist(tx, ids)` ≡ id başına varlık; küçük harf id kümesi. Tekil `groupExists` kalkar.
 *  - `createIdentityReadPort()` (index) config'siz — worker kompozisyonu.
 * Kilit davranışı ayrı dosyada: read-port-locks.concurrency.test.ts.
 */
let h: Harness;
const tenants: string[] = [];

beforeAll(async () => {
  h = await createHarness();
});

afterEach(async () => {
  for (const tenantId of tenants.splice(0)) await cleanupTenant(h.truth, tenantId);
});

afterAll(() => h.close());

async function tenant() {
  const t = await h.createTenant();
  tenants.push(t.tenantId);
  return t;
}

/** Davet (invited) + isteğe bağlı durum geçişi; `status` verilmezse davetli kalır. */
async function member(
  t: { tenantId: string; slug: string; adminUserId: string },
  label: string,
  status?: 'active' | 'suspended',
): Promise<string> {
  const rc = adminRc(t.tenantId, t.adminUserId);
  const dto = await h.db.tenant(t.tenantId, (tx) =>
    h.identity.members.invite(commandCtx(rc, tx), { email: `${label}-${t.slug}@example.test` }),
  );
  if (status === 'active' || status === 'suspended') {
    await h.db.tenant(t.tenantId, (tx) =>
      h.identity.members.activate(commandCtx(rc, tx), dto.user.id),
    );
  }
  if (status === 'suspended') {
    await h.db.tenant(t.tenantId, (tx) =>
      h.identity.members.update(commandCtx(rc, tx), dto.user.id, { status: 'suspended' }),
    );
  }
  return dto.user.id;
}

async function group(t: { tenantId: string; adminUserId: string }, name: string): Promise<string> {
  const dto = await h.db.tenant(t.tenantId, (tx) =>
    h.identity.groups.create(commandCtx(adminRc(t.tenantId, t.adminUserId), tx), { name }),
  );
  return dto.id;
}

/** Üyeliğin DB'deki created_at'i (BYPASSRLS gerçek değer). */
async function createdAtOf(tenantId: string, userId: string): Promise<Date> {
  const [row] = await h.truth<{ created_at: Date }[]>`
    SELECT created_at FROM tenant_members WHERE tenant_id = ${tenantId} AND user_id = ${userId}`;
  if (!row) throw new Error('üyelik satırı yok');
  return row.created_at;
}

/** µs hassasiyetli DB değeri (S2 (a)): `sinceExact` metni bununla aynı ana karşılık gelmeli. */
async function sameInstant(tenantId: string, userId: string, text: string): Promise<boolean> {
  const [row] = await h.truth<{ same: boolean }[]>`
    SELECT created_at = ${text}::text::timestamptz AS same
      FROM tenant_members WHERE tenant_id = ${tenantId} AND user_id = ${userId}`;
  return row?.same === true;
}

/**
 * `users` üzerindeki sıralı + index tarama sayacı (A7a `groupMembersScans` kalıbı): `pg_stat_xact_*` bu backend'in
 * henüz boşaltılmamış sayaçları → yalnızca AYNI tx içindeki önce/sonra farkı anlamlı.
 */
async function usersScans(tx: TenantTx): Promise<number> {
  const rows = await drizzleTx(tx).execute<{ scans: number }>(
    sql`SELECT (coalesce(seq_scan, 0) + coalesce(idx_scan, 0))::int AS scans
          FROM pg_stat_xact_user_tables WHERE relid = 'users'::regclass`,
  );
  const [row] = rows;
  return row?.scans ?? 0;
}

describe('IdentityReadPort batched membership (A7b · BL-52)', () => {
  it("getMemberships(ids) equals the per-id getMembership answers for active, invited and suspended members; another tenant's member and unknown ids are absent", async () => {
    // Arrange
    const t = await tenant();
    const other = await tenant();
    const active = await member(t, 'ann', 'active');
    const invited = await member(t, 'zed');
    const suspended = await member(t, 'sam', 'suspended');
    const outsider = await member(other, 'carol', 'active');
    const unknownId = uuidv7();
    const ids = [suspended, outsider, unknownId, invited, active];

    // Act
    const { batch, singles } = await h.db.tenant(t.tenantId, async (tx) => {
      const single = new Map<string, unknown>();
      for (const id of ids) {
        const state = await h.identity.readPort.getMembership(tx, id);
        if (state) single.set(id, state);
      }
      return { batch: await h.identity.readPort.getMemberships(tx, ids), singles: single };
    });

    // Assert
    expect(singles.size).toBe(3);
    expect(batch).toEqual(singles);
  });

  it('getMembership carries status, isTenantAdmin, since = tenant_members.created_at and sinceExact = the same instant to the microsecond', async () => {
    // Arrange
    const t = await tenant();
    const zed = await member(t, 'zed');

    // Act
    const state = await h.db.tenant(t.tenantId, (tx) => h.identity.readPort.getMembership(tx, zed));

    // Assert
    expect(state).toEqual({
      status: 'invited',
      isTenantAdmin: false,
      since: await createdAtOf(t.tenantId, zed),
      sinceExact: expect.any(String),
    });
    expect(await sameInstant(t.tenantId, zed, state?.sinceExact ?? '')).toBe(true);
  });

  it('getMemberships keys the Map by the canonical lower-case id when called with UPPER-case ids', async () => {
    // Arrange
    const t = await tenant();
    const ann = await member(t, 'ann', 'active');

    // Act
    const states = await h.db.tenant(t.tenantId, (tx) =>
      h.identity.readPort.getMemberships(tx, [ann.toUpperCase()]),
    );

    // Assert
    expect([...states.keys()]).toEqual([ann]);
  });

  it('getMemberships with an empty id list returns an empty Map', async () => {
    // Arrange
    const t = await tenant();

    // Act
    const states = await h.db.tenant(t.tenantId, (tx) =>
      h.identity.readPort.getMemberships(tx, []),
    );

    // Assert
    expect(states).toEqual(new Map());
  });

  it('getMembership does not touch the users table (no join), while members.find in the same tx does (positive control)', async () => {
    // Arrange
    const t = await tenant();
    const ann = await member(t, 'ann', 'active');

    // Act — tek tx: port öncesi/sonrası sayaç farkı; ardından join'li repo okumasının farkı
    const measured = await h.db.tenant(t.tenantId, async (tx) => {
      const before = await usersScans(tx);
      const state = await h.identity.readPort.getMembership(tx, ann);
      const afterPort = await usersScans(tx);
      await h.repo.members.find(tx, ann);
      const afterFind = await usersScans(tx);
      return {
        found: state !== null,
        portScans: afterPort - before,
        findScans: afterFind - afterPort,
      };
    });

    // Assert — önce pozitif kontrol: 0'ın "sayaç işlemiyor"dan gelmediğini gösterir
    expect(measured.findScans).toBeGreaterThan(0);
    expect({ found: measured.found, portScans: measured.portScans }).toEqual({
      found: true,
      portScans: 0,
    });
  });
});

describe('IdentityReadPort batched group existence (A7b · BL-52 / BG-67)', () => {
  it("groupsExist(ids) equals per-id existence (repository findById): this tenant's groups only, another tenant's group and unknown ids absent", async () => {
    // Arrange
    const t = await tenant();
    const other = await tenant();
    const backend = await group(t, 'backend');
    const ops = await group(t, 'ops');
    const foreign = await group(other, 'backend');
    const ids = [ops, foreign, uuidv7(), backend];

    // Act
    const { batch, singles } = await h.db.tenant(t.tenantId, async (tx) => {
      const single = new Set<string>();
      for (const id of ids) if ((await h.repo.groups.findById(tx, id)) !== null) single.add(id);
      return { batch: await h.identity.readPort.groupsExist(tx, ids), singles: single };
    });

    // Assert
    expect(singles).toEqual(new Set([backend, ops]));
    expect(batch).toEqual(singles);
  });

  it('groupsExist answers with the canonical lower-case id for an UPPER-case input and an empty Set for []', async () => {
    // Arrange
    const t = await tenant();
    const backend = await group(t, 'backend');

    // Act
    const read = await h.db.tenant(t.tenantId, async (tx) => ({
      upper: await h.identity.readPort.groupsExist(tx, [backend.toUpperCase()]),
      empty: await h.identity.readPort.groupsExist(tx, []),
    }));

    // Assert
    expect(read).toEqual({ upper: new Set([backend]), empty: new Set() });
  });

  it('the read port exposes exactly the A7b surface: groupExists is gone (replaced by groupsExist)', () => {
    // Arrange + Act
    const keys = Object.keys(h.identity.readPort).sort();

    // Assert
    expect(keys).toEqual([
      'getGroupIdsOf',
      'getMembership',
      'getMemberships',
      'groupsExist',
      'listActiveMemberIds',
      'listGroupMemberIds',
    ]);
  });
});

describe('createIdentityReadPort (A7b — config-free worker composition)', () => {
  it("answers getMemberships and groupsExist inside the caller's tenant tx like the module's read port", async () => {
    // Arrange
    const t = await tenant();
    const ann = await member(t, 'ann', 'active');
    const backend = await group(t, 'backend');
    const port = createIdentityReadPort();

    // Act
    const read = await h.db.tenant(t.tenantId, async (tx) => ({
      fromWorker: {
        members: await port.getMemberships(tx, [ann, t.adminUserId]),
        groups: await port.groupsExist(tx, [backend]),
      },
      fromModule: {
        members: await h.identity.readPort.getMemberships(tx, [ann, t.adminUserId]),
        groups: await h.identity.readPort.groupsExist(tx, [backend]),
      },
    }));

    // Assert
    expect(read.fromWorker.members.size).toBe(2);
    expect(read.fromWorker).toEqual(read.fromModule);
  });
});
