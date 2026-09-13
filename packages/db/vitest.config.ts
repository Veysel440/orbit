import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // unit: saf fonksiyonlar. integration (testcontainers) `pnpm test:int` ile ayrı config'te (P0.2).
    include: ['test/unit/**/*.test.ts'],
    environment: 'node',
  },
});
