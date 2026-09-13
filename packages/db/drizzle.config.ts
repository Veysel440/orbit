import { defineConfig } from 'drizzle-kit';

/**
 * drizzle-kit yalnızca *taslak* üretmek için kullanılır (`pnpm db:generate` → `.drizzle/`,
 * git'e girmez). Gerçek migration'lar elle yazılır: `migrations/NNNN_<ad>.sql` (`-- up` / `-- down`).
 * Bkz. packages/db/CLAUDE.md.
 */
export default defineConfig({
  dialect: 'postgresql',
  schema: './src/schema/index.ts',
  out: './.drizzle',
  dbCredentials: {
    url: process.env['DATABASE_URL'] ?? 'postgresql://orbit:orbit@localhost:5432/orbit_dev',
  },
  strict: true,
  verbose: true,
});
