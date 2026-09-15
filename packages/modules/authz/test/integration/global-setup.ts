import { createTestDatabase } from '@orbit/db/testing';

export const AUTHZ_TEST_DB = 'orbit_test_authz';

/** Bir kez: authz test DB'si sıfırdan (drop/create + gerçek migration'lar, 0003_authz dahil). */
export default async function globalSetup(): Promise<() => Promise<void>> {
  await createTestDatabase(AUTHZ_TEST_DB, { migrate: true });
  return async () => undefined;
}
