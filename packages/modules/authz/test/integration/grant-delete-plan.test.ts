import { PERMISSIONS, type Permission } from '@orbit/contracts';
import { uuidv7 } from '@orbit/core';
import { drizzleTx, type TenantTx } from '@orbit/db';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import type { Grant } from '../../src/index.js';
import { createHarness, type Harness } from './harness.js';

/**
 * BL-202 (A7b, db-specialist d3d): ESKİ `deleteGrantsInIdOrder` tek ifadeydi (bugün `lockGrantIdsInOrder` +
 * `deleteLockedGrants`, iki ifade) —
 * `DELETE … WHERE id IN (SELECT id … ORDER BY id FOR UPDATE)`. Tenant tahmini düşükken (ANALYZE'dan sonra büyümüş
 * tenant) planlayıcı `Nested Loop Semi Join` seçer: dış taraf tenant'ın TÜM grant'leri (T), iç taraf `LockRows ← Sort`
 * her dış satırda yeniden taranır ve o ana kadar dönen satırları YENİDEN kilitler → iş O(T × N) (15k grant'lı tenant'ta
 * N=1000 → 3,6 s / 14,5M buffer; düz DELETE 6-9 ms).
 *
 * Deterministik kurulum (süre değil sayım):
 *  - Bayat istatistik: arka plan tenant'ı (200 grant, commit'li) + `ANALYZE permission_grants` (migrator; veri yazmaz,
 *    yalnızca planlayıcı istatistiği — üretimdeki "ANALYZE'dan sonra büyüyen tenant" koşulu). Ölçülen tenant'ın T grant'i
 *    ÖLÇÜMLE AYNI tx'te, orbit_app + repository `insertMany` ile yazılır ve tx sonunda geri alınır: commit edilmemiş satır
 *    (auto)ANALYZE örneklemine giremez → tenant tahmini her koşuda ~1 satır, plan otovakum zamanlamasından bağımsız.
 *  - `SET LOCAL enable_hashagg/hashjoin/mergejoin = off`: alt sorguyu tekilleştirip pkey'le birleştiren alternatifleri
 *    kapatır (yalnızca join'li tek ifadeyi etkiler; düzeltmenin tek tablolu iki ifadesi bunlardan etkilenmez).
 *  - Ölçüt: `pg_stat_get_xact_blocks_fetched('permission_grants')` — bu tx'te tablonun heap'ine yapılan buffer erişimi
 *    (indeks ilişkileri ayrı sayılır). Yeniden kilitleme her seferinde heap buffer'ı okur; LockRows rescan'i burada
 *    görünür, süre ölçülmez.
 *
 * Eşik `T + 10 × N`: bayat istatistikte düzeltilmiş iki ifadeden DELETE de tenant önekli indeksi tarayabilir (d3d'de
 * HEAD'in düz DELETE'i de öyle) → en fazla bir tenant geçişi (satır başına ≤ 1 heap erişimi = T) kabul edilir; id başına
 * kilit + silme + RETURNING için ≤ 10 erişim (ölçülen ≈ 5). Hata O(T × N/2): N=50'de ~99 000, eşik 2 500.
 */
let h: Harness;
let backgroundTenant: string;
const tenants: string[] = [];

/** Ölçülen tenant'ın grant sayısı (T). */
const TENANT_GRANTS = 2_000;
/** Id başına izin verilen heap erişimi (kilit + silme + RETURNING; düzeltilmiş iki ifadede ölçülen ≈ 5). */
const HEAP_ACCESS_PER_ID = 10;

type GrantInput = Grant;

function userGrant(schemeId: string, permission: Permission, granteeId: string): GrantInput {
  return {
    id: uuidv7(),
    schemeId,
    permission,
    granteeType: 'user',
    granteeId,
    condition: [],
    createdAt: h.clock.now(),
    createdBy: null,
  };
}

async function insertScheme(tx: TenantTx, tenantId: string, name: string): Promise<string> {
  const schemeId = uuidv7();
  const now = h.clock.now();
  await h.repo.schemes.insert(
    { tx, tenantId },
    { id: schemeId, name, description: null, isDefault: false, createdAt: now, updatedAt: now },
  );
  return schemeId;
}

async function newTenant(): Promise<string> {
  const tenantId = await h.createTenantRow();
  tenants.push(tenantId);
  return tenantId;
}

/** Bu tx'te `permission_grants` heap'ine yapılan buffer erişimi (hit + read). */
async function heapBlocksFetched(tx: TenantTx): Promise<number> {
  const rows = (await drizzleTx(tx).execute(
    sql`SELECT pg_stat_get_xact_blocks_fetched('permission_grants'::regclass)::int AS n`,
  )) as unknown as Array<{ n: number }>;
  return Number(rows[0]?.n);
}

class Rollback extends Error {}

interface StaleTenant {
  tx: TenantTx;
  tenantId: string;
  /** Tenant'ın T grant'i, yazılma sırasıyla; ilk `PERMISSIONS.length` satırı `heavyUser`'ın. */
  grants: GrantInput[];
  heavyUser: string;
}

/**
 * Bayat istatistikli büyük tenant: T grant aynı (geri alınacak) tx'te yazılır, planlayıcı düğmeleri kapatılır, `act`
 * ölçülür. Hiçbir satır commit edilmez (tenants satırı hariç — afterEach siler).
 */
async function measureOnStaleTenant<R>(
  act: (t: StaleTenant) => Promise<R>,
): Promise<{ result: R; heapBlocks: number }> {
  const tenantId = await newTenant();
  let measured: { result: R; heapBlocks: number } | undefined;
  await h.db
    .tenant(tenantId, async (tx) => {
      const schemeId = await insertScheme(tx, tenantId, 'Large');
      const heavyUser = uuidv7();
      const grants = Array.from({ length: TENANT_GRANTS }, (_, i) =>
        i < PERMISSIONS.length
          ? userGrant(schemeId, PERMISSIONS[i] as Permission, heavyUser)
          : userGrant(schemeId, 'issue.edit', uuidv7()),
      );
      await h.repo.grants.insertMany({ tx, tenantId }, grants);
      for (const setting of ['enable_hashagg', 'enable_hashjoin', 'enable_mergejoin'])
        await drizzleTx(tx).execute(sql.raw(`SET LOCAL ${setting} = off`));

      const before = await heapBlocksFetched(tx);
      const result = await act({ tx, tenantId, grants, heavyUser });
      measured = { result, heapBlocks: (await heapBlocksFetched(tx)) - before };
      throw new Rollback();
    })
    .catch((error: unknown) => {
      if (!(error instanceof Rollback)) throw error;
    });
  if (!measured) throw new Error('ölçüm yapılmadı');
  return measured;
}

beforeAll(async () => {
  h = await createHarness();
  // Salt-okunur arka plan: istatistikteki tek tenant (MCV); ölçülen tenant'lar istatistikte yok → tahmin ~1 satır
  backgroundTenant = await h.createTenantRow();
  await h.db.tenant(backgroundTenant, async (tx) => {
    const schemeId = await insertScheme(tx, backgroundTenant, 'Background');
    await h.repo.grants.insertMany(
      { tx, tenantId: backgroundTenant },
      Array.from({ length: 200 }, () => userGrant(schemeId, 'issue.edit', uuidv7())),
    );
  });
  await h.truth`ANALYZE permission_grants`;
});

afterEach(async () => {
  for (const tenantId of tenants.splice(0)) await h.deleteTenant(tenantId);
});

afterAll(async () => {
  await h.deleteTenant(backgroundTenant);
  await h.close();
});

describe('BL-202: grant deletes do work proportional to N, not tenant size × N, under stale planner stats', () => {
  it('grants.deleteMany(50 ids) on a 2 000-grant tenant fetches permission_grants heap blocks at most T + 10 × N times', async () => {
    // Arrange
    const n = 50;

    // Act
    const { result, heapBlocks } = await measureOnStaleTenant(async ({ tx, tenantId, grants }) => {
      const ids = grants.slice(500, 500 + n).map((g) => g.id);
      const deleted = await h.repo.grants.deleteMany({ tx, tenantId }, ids);
      return { ids, deleted };
    });

    // Assert
    expect([...result.deleted].sort(), 'ön koşul: istenen 50 grant silindi').toEqual(
      [...result.ids].sort(),
    );
    expect(heapBlocks, `heap erişimi ${heapBlocks}; eşik T + 10·N`).toBeLessThanOrEqual(
      TENANT_GRANTS + HEAP_ACCESS_PER_ID * n,
    );
  });

  it('grants.deleteByGrantee(user with one grant per permission) on a 2 000-grant tenant fetches permission_grants heap blocks at most T + 10 × N times', async () => {
    // Arrange
    const n = PERMISSIONS.length;

    // Act
    const { result, heapBlocks } = await measureOnStaleTenant(
      async ({ tx, tenantId, grants, heavyUser }) => {
        const deleted = await h.repo.grants.deleteByGrantee({ tx, tenantId }, 'user', heavyUser);
        return { expected: grants.slice(0, n).map((g) => g.id), deleted };
      },
    );

    // Assert
    expect(
      result.deleted.map((g) => g.id).sort(),
      `ön koşul: kullanıcının ${n} grant'i silindi`,
    ).toEqual([...result.expected].sort());
    expect(heapBlocks, `heap erişimi ${heapBlocks}; eşik T + 10·N`).toBeLessThanOrEqual(
      TENANT_GRANTS + HEAP_ACCESS_PER_ID * n,
    );
  });
});

describe('BL-202 semantics lock: grant deletes return exactly the rows they deleted', () => {
  it("grants.deleteMany returns only the tenant's existing ids; unknown and other-tenant ids are neither returned nor deleted", async () => {
    // Arrange
    const tenantA = await newTenant();
    const tenantB = await newTenant();
    const user = uuidv7();
    const a = await h.db.tenant(tenantA, async (tx) => {
      const schemeId = await insertScheme(tx, tenantA, 'A');
      const rows = [
        userGrant(schemeId, 'project.browse', user),
        userGrant(schemeId, 'issue.edit', user),
        userGrant(schemeId, 'issue.delete', user),
      ];
      await h.repo.grants.insertMany({ tx, tenantId: tenantA }, rows);
      return { schemeId, ids: rows.map((g) => g.id) as [string, string, string] };
    });
    const b = await h.db.tenant(tenantB, async (tx) => {
      const schemeId = await insertScheme(tx, tenantB, 'B');
      const row = userGrant(schemeId, 'project.browse', user);
      await h.repo.grants.insertMany({ tx, tenantId: tenantB }, [row]);
      return { schemeId, id: row.id };
    });
    const [keep, del1, del2] = a.ids;

    // Act
    const deleted = await h.db.tenant(tenantA, (tx) =>
      h.repo.grants.deleteMany({ tx, tenantId: tenantA }, [del2, uuidv7(), b.id, del1]),
    );

    // Assert
    const remainingA = await h.db.tenant(tenantA, (tx) =>
      h.repo.grants.listForScheme({ tx, tenantId: tenantA }, a.schemeId),
    );
    const remainingB = await h.db.tenant(tenantB, (tx) =>
      h.repo.grants.listForScheme({ tx, tenantId: tenantB }, b.schemeId),
    );
    expect({
      deleted: [...deleted].sort(),
      remainingA: remainingA.map((g) => g.id),
      remainingB: remainingB.map((g) => g.id),
    }).toEqual({ deleted: [del1, del2].sort(), remainingA: [keep], remainingB: [b.id] });
  });

  it("grants.deleteByGrantee in tenant A deletes and returns only A's grants of that grantee; tenant B's grants of the same id stay", async () => {
    // Arrange
    const tenantA = await newTenant();
    const tenantB = await newTenant();
    const user = uuidv7();
    const other = uuidv7();
    const a = await h.db.tenant(tenantA, async (tx) => {
      const schemeId = await insertScheme(tx, tenantA, 'A');
      const mine = [
        userGrant(schemeId, 'project.browse', user),
        userGrant(schemeId, 'issue.edit', user),
      ];
      const others = [userGrant(schemeId, 'project.browse', other)];
      await h.repo.grants.insertMany({ tx, tenantId: tenantA }, [...mine, ...others]);
      return { schemeId, mine: mine.map((g) => g.id), others: others.map((g) => g.id) };
    });
    const b = await h.db.tenant(tenantB, async (tx) => {
      const schemeId = await insertScheme(tx, tenantB, 'B');
      const row = userGrant(schemeId, 'project.browse', user);
      await h.repo.grants.insertMany({ tx, tenantId: tenantB }, [row]);
      return { schemeId, id: row.id };
    });

    // Act
    const deleted = await h.db.tenant(tenantA, (tx) =>
      h.repo.grants.deleteByGrantee({ tx, tenantId: tenantA }, 'user', user),
    );

    // Assert
    const remainingA = await h.db.tenant(tenantA, (tx) =>
      h.repo.grants.listForScheme({ tx, tenantId: tenantA }, a.schemeId),
    );
    const remainingB = await h.db.tenant(tenantB, (tx) =>
      h.repo.grants.listForScheme({ tx, tenantId: tenantB }, b.schemeId),
    );
    expect({
      deleted: deleted.map((g) => g.id).sort(),
      remainingA: remainingA.map((g) => g.id),
      remainingB: remainingB.map((g) => g.id),
    }).toEqual({ deleted: [...a.mine].sort(), remainingA: a.others, remainingB: [b.id] });
  });
});
