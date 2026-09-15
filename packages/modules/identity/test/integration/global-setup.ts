import { createTestDatabase } from '@orbit/db/testing';

export const IDENTITY_TEST_DB = 'orbit_test_identity';

/** Bir kez: identity test DB'si sıfırdan (drop/create + gerçek migration'lar, 0002_identity dahil). */
export default async function globalSetup(): Promise<() => Promise<void>> {
  await createTestDatabase(IDENTITY_TEST_DB, { migrate: true });
  return async () => undefined;
}
