import { defineConfig } from 'vitest/config';

/**
 * Integration testler: gerçek Postgres (.env → DATABASE_URL* , port 5433).
 * globalSetup test DB'sini (orbit_test) sıfırdan kurar; test dosyaları paralel koşar,
 * her test kendi tenant id'leriyle izole olur.
 */
export default defineConfig({
  test: {
    include: ['test/integration/**/*.test.ts'],
    environment: 'node',
    globalSetup: ['test/integration/global-setup.ts'],
    testTimeout: 20_000,
    hookTimeout: 60_000,
  },
});
