import { describe, expect, it } from 'vitest';

import { RlsBypassRoleError, assertAppRole, createDb } from '../../src/index.js';
import { resolveTestDbUrls } from './env.js';

/**
 * BL-23 — boot'ta rol denetimi: `assertAppRole(db)` bağlantı rolü superuser/BYPASSRLS ise `RlsBypassRoleError`
 * fırlatır. `withTenant`'ın havuz başına kontrolünü paylaşır (aynı cache). Böylece `db.db`/`db.sql` yolları
 * (relay, seed) ilk `db.tenant()` çağrısını beklemeden yanlış DSN'de durur. Boot çağrı yerleri:
 * test/unit/boot-role-check.test.ts. Her test kendi havuzunu açar ve kapatır.
 */
describe('assertAppRole(db): boot-time RLS role check (BL-23)', () => {
  const urls = resolveTestDbUrls();

  it('resolves for the orbit_app role (subject to RLS)', async () => {
    // Arrange
    const app = createDb({ url: urls.app, max: 1 });
    try {
      // Act
      const check = assertAppRole(app);

      // Assert
      await expect(check).resolves.toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it('rejects the migrator DSN (BYPASSRLS) with RlsBypassRoleError before any tenant query runs', async () => {
    // Arrange
    const migrator = createDb({ url: urls.migrator, max: 1 });
    try {
      // Act
      const check = assertAppRole(migrator);

      // Assert
      await expect(check).rejects.toBeInstanceOf(RlsBypassRoleError);
      await expect(assertAppRole(migrator)).rejects.toMatchObject({ role: 'orbit_migrator' });
    } finally {
      await migrator.close();
    }
  });

  it('is idempotent per pool: a second call on the same connection also resolves', async () => {
    // Arrange
    const app = createDb({ url: urls.app, max: 1 });
    try {
      // Act
      const first = await assertAppRole(app);
      const second = await assertAppRole(app);

      // Assert
      expect([first, second]).toEqual([undefined, undefined]);
    } finally {
      await app.close();
    }
  });
});
