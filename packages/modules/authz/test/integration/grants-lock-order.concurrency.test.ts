import { uuidv7 } from '@orbit/core';
import { drizzleTx, type TenantTx } from '@orbit/db';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import type { Grant } from '../../src/index.js';
import {
  backendPid,
  createHarness,
  deferred,
  pgCode,
  untilBlockedOrSettled,
  type Harness,
} from './harness.js';

/**
 * A7b · İ1 (db-specialist E2d): `grants.deleteMany(ids)` ve `grants.deleteByGrantee(type, id)` aynı grant satırlarını
 * FARKLI sırada kilitleyebiliyordu (pkey sırası ↔ grantee index'inin heap/TID sırası) → `replace` ∥ `roles.delete` iki
 * satırlı döngü (40P01). Sözleşme: ikisi de satırları `id` sırasıyla kilitler — önce `SELECT id … ORDER BY id FOR UPDATE`,
 * sonra kilitli id'lerle `DELETE … id = ANY` (iki ifade; tek ifadeli `IN (SELECT … FOR UPDATE)` biçimi BL-202 ile kalktı).
 *
 * Deterministik kanıt (plan bağımsız): yüksek id'li satır FİZİKSEL olarak önce yazılır (ctid ön koşulu assert edilir)
 * ve testin tx'i planlayıcıyı fiziksel sıraya zorlar (`enable_indexscan/bitmapscan/indexonlyscan = off` → seq scan).
 * Oturum X yüksek id'yi `FOR UPDATE` tutar; silme onu beklerken (pg_blocking_pids) üçüncü oturum düşük id'yi
 * `FOR UPDATE NOWAIT` ile dener:
 *  - id sıralı kilit → düşük id zaten silen tx'te → 55P03 (lock_not_available);
 *  - fiziksel/plan sırası → silme yüksek id'de takıldı, düşük id'ye hiç varmadı → kilit serbest.
 * `pg_locks` yeterli değil: alınmış satır kilidi tuple başlığında durur, `pg_locks`'ta görünmez (yalnızca bekleyen).
 */
let h: Harness;
const tenants: string[] = [];

beforeAll(async () => {
  h = await createHarness();
});

afterEach(async () => {
  for (const tenantId of tenants.splice(0)) await h.deleteTenant(tenantId);
});

afterAll(async () => {
  await h.close();
});

interface Pair {
  tenantId: string;
  schemeId: string;
  userId: string;
  low: string;
  high: string;
}

/** Tenant + şema + aynı kullanıcıya iki grant; yüksek id'li satır fiziksel olarak önce (tek INSERT, VALUES sırası). */
async function pairWithHighFirst(): Promise<Pair> {
  const tenantId = await h.createTenantRow();
  tenants.push(tenantId);
  const schemeId = uuidv7();
  const userId = uuidv7();
  const [low, high] = [uuidv7(), uuidv7()].sort() as [string, string];
  const now = h.clock.now();
  const grant = (id: string, permission: Grant['permission']): Grant => ({
    id,
    schemeId,
    permission,
    granteeType: 'user',
    granteeId: userId,
    condition: [],
    createdAt: now,
    createdBy: null,
  });
  await h.db.tenant(tenantId, async (tx) => {
    const ctx = { tx, tenantId };
    await h.repo.schemes.insert(ctx, {
      id: schemeId,
      name: 'Order',
      description: null,
      isDefault: false,
      createdAt: now,
      updatedAt: now,
    });
    await h.repo.grants.insertMany(ctx, [grant(high, 'issue.edit'), grant(low, 'project.browse')]);
  });
  return { tenantId, schemeId, userId, low, high };
}

async function physicalOrder(p: Pair): Promise<string[]> {
  const rows = await h.truth<Array<{ id: string }>>`
    SELECT id FROM permission_grants WHERE id IN (${p.low}, ${p.high}) ORDER BY ctid`;
  return rows.map((r) => r.id);
}

/** Planlayıcıyı fiziksel sıraya zorla (yalnızca bu tx). */
async function forcePhysicalOrderPlan(tx: TenantTx): Promise<void> {
  for (const setting of ['enable_indexscan', 'enable_indexonlyscan', 'enable_bitmapscan'])
    await drizzleTx(tx).execute(sql.raw(`SET LOCAL ${setting} = off`));
}

/**
 * X: yüksek id'yi FOR UPDATE tutar (ayrı havuz). `del` silmeyi başlatır; X'i beklediği görülünce düşük id NOWAIT ile
 * denenir; sonra X bırakılır. Sonuç: kapı nedeni + prob sonucu + silmenin dönüşü.
 */
async function probeWhileDeleteWaits(p: Pair, del: (tx: TenantTx) => Promise<unknown>) {
  const xPid = deferred<number>();
  const xRelease = deferred<void>();
  const holder = h.peer().tenant(p.tenantId, async (tx) => {
    await drizzleTx(tx).execute(
      sql`SELECT id FROM permission_grants WHERE tenant_id = ${p.tenantId} AND id = ${p.high} FOR UPDATE`,
    );
    xPid.resolve(await backendPid(tx));
    await xRelease.promise;
  });
  const pid = await xPid.promise;
  const deleting = h.db.tenant(p.tenantId, async (tx) => {
    await forcePhysicalOrderPlan(tx);
    return del(tx);
  });
  deleting.catch(() => undefined);
  const openedBy = await untilBlockedOrSettled(h.truth, pid, deleting);
  const probe = await h.db
    .tenant(p.tenantId, (tx) =>
      drizzleTx(tx).execute(
        sql`SELECT id FROM permission_grants WHERE tenant_id = ${p.tenantId} AND id = ${p.low} FOR UPDATE NOWAIT`,
      ),
    )
    .then(
      () => 'free',
      (error: unknown) => pgCode(error) ?? String(error),
    );
  xRelease.resolve();
  await holder;
  const result = await deleting;
  return { openedBy, probe, result };
}

describe('İ1: grant deletes lock rows in id order regardless of the plan', () => {
  it('grants.deleteMany([high, low]) waiting for the higher id already holds the lower id (NOWAIT probe → 55P03) and returns both deleted ids', async () => {
    // Arrange
    const p = await pairWithHighFirst();
    expect(await physicalOrder(p), 'ön koşul: yüksek id fiziksel olarak önce').toEqual([
      p.high,
      p.low,
    ]);

    // Act
    const r = await probeWhileDeleteWaits(p, (tx) =>
      h.repo.grants.deleteMany({ tx, tenantId: p.tenantId }, [p.high, p.low]),
    );

    // Assert
    expect({
      openedBy: r.openedBy,
      probe: r.probe,
      deleted: Array.isArray(r.result) ? [...(r.result as string[])].sort() : r.result,
    }).toEqual({ openedBy: 'blocked', probe: '55P03', deleted: [p.low, p.high] });
  });

  it('grants.deleteByGrantee(user) waiting for the higher id already holds the lower id (NOWAIT probe → 55P03) and returns both grants', async () => {
    // Arrange
    const p = await pairWithHighFirst();
    expect(await physicalOrder(p), 'ön koşul: yüksek id fiziksel olarak önce').toEqual([
      p.high,
      p.low,
    ]);

    // Act
    const r = await probeWhileDeleteWaits(p, (tx) =>
      h.repo.grants.deleteByGrantee({ tx, tenantId: p.tenantId }, 'user', p.userId),
    );

    // Assert
    expect({
      openedBy: r.openedBy,
      probe: r.probe,
      deleted: (r.result as Grant[]).map((g) => g.id).sort(),
    }).toEqual({ openedBy: 'blocked', probe: '55P03', deleted: [p.low, p.high] });
  });
});

/**
 * BL-202 semantik kilidi (düzeltme iki ifadeye bölünürken korunmalı): silme `low`'u kilitlemeye çalışırken onu silmiş
 * eşzamanlı tx commit ederse (READ COMMITTED yeniden kontrol → satır yok) dönüşte `low` YER ALMAZ — dönen liste
 * gerçekten bu tx'in sildikleridir (event `removed` listesi buna dayanır).
 */
async function deleteWhileConcurrentDeleteCommits(
  p: Pair,
  del: (tx: TenantTx) => Promise<unknown>,
): Promise<{ openedBy: string; result: unknown }> {
  const xPid = deferred<number>();
  const xRelease = deferred<void>();
  const concurrent = h.peer().tenant(p.tenantId, async (tx) => {
    await drizzleTx(tx).execute(
      sql`DELETE FROM permission_grants WHERE tenant_id = ${p.tenantId} AND id = ${p.low}`,
    );
    xPid.resolve(await backendPid(tx));
    await xRelease.promise;
  });
  const pid = await xPid.promise;
  const deleting = h.db.tenant(p.tenantId, (tx) => del(tx));
  deleting.catch(() => undefined);
  const openedBy = await untilBlockedOrSettled(h.truth, pid, deleting);
  xRelease.resolve();
  await concurrent;
  return { openedBy, result: await deleting };
}

describe('BL-202: a grant deleted by a concurrent committed transaction is not reported as deleted', () => {
  it('grants.deleteMany([low, high]) blocked on a concurrent delete of low returns only high after that delete commits', async () => {
    // Arrange
    const p = await pairWithHighFirst();

    // Act
    const r = await deleteWhileConcurrentDeleteCommits(p, (tx) =>
      h.repo.grants.deleteMany({ tx, tenantId: p.tenantId }, [p.low, p.high]),
    );

    // Assert
    expect(r).toEqual({ openedBy: 'blocked', result: [p.high] });
  });

  it("grants.deleteByGrantee(user) blocked on a concurrent delete of the user's low grant returns only the high grant after that delete commits", async () => {
    // Arrange
    const p = await pairWithHighFirst();

    // Act
    const r = await deleteWhileConcurrentDeleteCommits(p, (tx) =>
      h.repo.grants.deleteByGrantee({ tx, tenantId: p.tenantId }, 'user', p.userId),
    );

    // Assert
    expect({
      openedBy: r.openedBy,
      deleted: (r.result as Grant[]).map((g) => g.id),
    }).toEqual({ openedBy: 'blocked', deleted: [p.high] });
  });
});
