import { defineConfig } from 'vitest/config';

/**
 * Integration testler: gerçek Postgres (`orbit_test_identity`, .env DATABASE_URL* port 5433).
 * Redis gerekmez; IdP in-process mock (test/fixtures/mock-idp). Dosyalar sıralı koşar (paylaşılan
 * global tablolar: users/tenants — her dosya kendi slug/e-posta uzayını kullanır, yine de sıralı daha öngörülebilir).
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
