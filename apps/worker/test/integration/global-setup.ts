import { createTestDatabase } from '@orbit/db/testing';

export const WORKER_TEST_DB = 'orbit_test_worker';

/** Bir kez: worker test DB'si sıfırdan (drop/create + gerçek migration'lar + rls_probe tablosu). */
export default async function globalSetup(): Promise<() => Promise<void>> {
  await createTestDatabase(WORKER_TEST_DB, { migrate: true, probeTable: true });
  return async () => undefined;
}
