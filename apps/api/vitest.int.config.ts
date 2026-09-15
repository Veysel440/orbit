import { defineConfig } from 'vitest/config';

/**
 * Integration testler: gerçek Postgres (`orbit_test_api`, .env DATABASE_URL* port 5433) + gerçek `buildApp`.
 * Turbo paketleri paralel koşturur → paket başına ayrı test DB adı.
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
