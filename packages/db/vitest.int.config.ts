import { defineConfig } from 'vitest/config';

/**
 * Integration testler: gerçek Postgres (.env → DATABASE_URL* , port 5433).
 * globalSetup test DB'sini (orbit_test) sıfırdan kurar; test dosyaları paralel koşar,
 * her test kendi tenant id'leriyle izole olur. İstisna: `outbox.test.ts` "backlog 0" iddiası TÜM tenantları kapsar —
 * outbox'a commit eden yeni bir dosya onunla yarışır (sözleşme dosyası tx'i geri alır; A2 db notu).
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
