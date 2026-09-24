import { uuidv7 } from '@orbit/core';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createDb, drizzleExecutor, drizzleTx, type DbConnection } from '../../src/index.js';
import { resolveTestDbUrls } from './env.js';

/**
 * BL-11 / K-02 — `db.tenant()`'ın callback'e verdiği tutamak OPAK: yalnızca `tenantId`; Drizzle tx'e erişim
 * `drizzleTx(handle)` ile (infrastructure). DB'siz sözleşme: test/unit/tenant-tx.test.ts.
 * Her test kendi tenant id'sini üretir; tablo yazımı yok (yalnızca GUC okuma) → temizlik gerekmez.
 */
describe('db.tenant(): opaque TenantTx handle (BL-11)', () => {
  const urls = resolveTestDbUrls();
  let app: DbConnection;

  beforeAll(() => {
    app = createDb({ url: urls.app, max: 2, applicationName: 'orbit-int-tenant-tx' });
  });

  afterAll(async () => {
    await app.close();
  });

  it('the handle given to the callback carries the requested tenantId', async () => {
    // Arrange
    const tenantId = uuidv7();

    // Act
    const seen = await app.tenant(tenantId, async (tx) => tx.tenantId);

    // Assert
    expect(seen).toBe(tenantId);
  });

  it('drizzleTx(handle) unwraps the very transaction whose app.tenant_id GUC is the handle tenant', async () => {
    // Arrange
    const tenantId = uuidv7();

    // Act
    const rows = await app.tenant(tenantId, async (tx) =>
      drizzleTx(tx).execute(sql`select current_setting('app.tenant_id', true) as t`),
    );

    // Assert
    expect([...(rows as unknown as Array<{ t: string }>)]).toEqual([{ t: tenantId }]);
  });

  it('the real handle is frozen and serialises to {"tenantId": …} only (no Drizzle tx / session leaks)', async () => {
    // Arrange
    const tenantId = uuidv7();

    // Act
    const { frozen, json } = await app.tenant(tenantId, async (tx) => ({
      frozen: Object.isFrozen(tx),
      json: JSON.stringify(tx),
    }));

    // Assert
    expect({ frozen, json }).toEqual({ frozen: true, json: `{"tenantId":"${tenantId}"}` });
  });

  it('a handle that escapes the callback is dead after the tx ends (A1 review sec MEDIUM-1)', async () => {
    // Arrange — kaçan tutamak commit sonrası havuza dönmüş bağlantıda başka tenant'ın tx'inde koşmasın
    const tenantId = uuidv7();
    const escaped = await app.tenant(tenantId, async (tx) => tx);

    // Act
    const unwrap = (): unknown => drizzleTx(escaped);

    // Assert
    expect(unwrap).toThrow(TypeError);
    expect(unwrap).toThrow(/db\.tenant/);
  });

  it('the tenant id is canonicalised to lower case (advisory-lock keys and GUC agree for any UUID casing)', async () => {
    // Arrange
    const tenantId = uuidv7();

    // Act
    const seen = await app.tenant(tenantId.toUpperCase(), async (tx) => tx.tenantId);

    // Assert
    expect(seen).toBe(tenantId);
  });

  it('drizzleExecutor(Database) returns the pool itself (global-table executors are not wrapped)', () => {
    // Arrange
    const pool = app.db;

    // Act
    const executor = drizzleExecutor(pool);

    // Assert
    expect(executor).toBe(pool);
  });
});
