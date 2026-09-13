import { defineConfig } from 'vitest/config';

/**
 * Integration testler: gerçek Postgres (`orbit_test_worker`, .env DATABASE_URL* port 5433) + gerçek Redis (.env REDIS_URL).
 * Dosyalar SIRALI koşar (outbox tablosu paylaşılır; her dosya kendi stream anahtarlarını kullanır ve tabloyu temizler).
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
