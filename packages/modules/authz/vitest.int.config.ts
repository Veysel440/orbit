import { defineConfig } from 'vitest/config';

/**
 * Integration testler: gerçek Postgres (`orbit_test_authz`, .env DATABASE_URL* port 5433) + gerçek Redis
 * (`REDIS_URL`; anahtarlar `orbit-test:<uuidv7>:authz:*`, teardown'da silinir). Dosyalar sıralı koşar.
 */
export default defineConfig({
  test: {
    include: ['test/integration/**/*.test.ts'],
    environment: 'node',
    globalSetup: ['test/integration/global-setup.ts'],
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
