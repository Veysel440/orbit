import { createTestDatabase } from '@orbit/db/testing';

export const API_TEST_DB = 'orbit_test_api';

export default async function globalSetup(): Promise<() => Promise<void>> {
  await createTestDatabase(API_TEST_DB, { migrate: true });
  return async () => undefined;
}
