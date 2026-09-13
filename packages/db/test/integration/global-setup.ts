import { createTestDatabase } from '../../src/testing/index.js';

/**
 * Bir kez çalışır: test DB'sini sıfırdan kurar (drop/create), gerçek migration'ları uygular,
 * probe tablosunu rls.sql şablonuyla oluşturur. Teardown DB'yi bırakır (hata ayıklamada incelenebilsin).
 */
export default async function globalSetup(): Promise<() => Promise<void>> {
  await createTestDatabase(undefined, { migrate: true, probeTable: true });
  return async () => undefined;
}
