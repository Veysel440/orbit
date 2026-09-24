import type { TenantTx } from '@orbit/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ADMIN_GUARD_LOCK_KEY } from '../../src/infrastructure/drizzle-repository.js';
import { createHarness, type Harness } from './harness.js';

/**
 * BL-72 — `members.lockAdminGuard` son-admin invariant'ının advisory kilidi: iki-int biçimi
 * `pg_advisory_xact_lock(726510007, hashtext(<tenant>))`. Tenant bağlamı (tutamak + GUC) yoksa kilit SESSİZCE
 * alınmamalı: bugün `hashtext(current_setting('app.tenant_id', true))` GUC yokken NULL → strict fonksiyon kilit
 * almadan NULL döner; havuzda GUC daha önce set edilmiş bağlantıda ise '' → tüm "bağlamsız" çağrılar aynı sahte
 * kilidi paylaşır. Beklenen: bağlamsız çağrı fırlatır (tip — TypeError (drizzleTx) ya da PG hatası — uygulamaya
 * bağlı; yalnızca "reddedildi" assert edilir).
 * Kilit gözlemi ikinci (migrator) bağlantıdan `pg_locks` ile; objid = hashtext(tenant) oid olarak (negatif hash →
 * `& 4294967295`).
 */
let h: Harness;

beforeAll(async () => {
  h = await createHarness();
});

afterAll(async () => {
  await h.close();
});

describe('members.lockAdminGuard advisory lock (BL-72)', () => {
  it('inside db.tenant() it holds the (726510007, hashtext(tenantId)) advisory lock, visible from another connection', async () => {
    // Arrange
    const t = await h.createTenant();
    const repo = h.identity.deps.repo;

    // Act
    const locks = await h.db.tenant(t.tenantId, async (tx) => {
      await repo.members.lockAdminGuard(tx);
      return h.truth<{ granted: boolean; objsubid: number }[]>`
        SELECT granted, objsubid FROM pg_locks
        WHERE locktype = 'advisory'
          AND classid = ${ADMIN_GUARD_LOCK_KEY}::bigint::oid
          AND objid::text::bigint = (hashtext(${t.tenantId})::bigint & 4294967295)`;
    });

    // Assert
    expect(ADMIN_GUARD_LOCK_KEY).toBe(726_510_007);
    expect(locks).toEqual([{ granted: true, objsubid: 2 }]);
  });

  it('outside a tenant transaction (raw tx, no handle, no GUC) it throws instead of silently skipping the lock', async () => {
    // Arrange
    const repo = h.identity.deps.repo;

    // Act
    const attempt = h.db.db.transaction((raw) =>
      repo.members.lockAdminGuard(raw as unknown as TenantTx),
    );

    // Assert
    await expect(attempt).rejects.toBeInstanceOf(Error);
  });

  it("with an empty app.tenant_id GUC (pooled connection after a tenant tx) it throws instead of locking hashtext('')", async () => {
    // Arrange
    const repo = h.identity.deps.repo;

    // Act
    const attempt = h.db.db.transaction(async (raw) => {
      await raw.execute(sql`SELECT set_config('app.tenant_id', '', true)`);
      await repo.members.lockAdminGuard(raw as unknown as TenantTx);
    });

    // Assert
    await expect(attempt).rejects.toBeInstanceOf(Error);
  });
});
