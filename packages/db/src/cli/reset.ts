/**
 * pnpm db:reset → `public` şemasını sıfırdan kurar ve tüm migration'ları uygular.
 *
 * YIKICI. CLAUDE.md gereği onaysız çalıştırılmaz; ek güvenlik olarak
 * `ORBIT_CONFIRM_RESET=yes` ortam değişkeni şarttır ve prod'da çalışmaz.
 */
import { migrateUp } from '../migrations/runner.js';
import { MIGRATIONS_DIR } from '../paths.js';
import { cliLogger, fail, withMigratorConnection } from './shared.js';

if (process.env['NODE_ENV'] === 'production') {
  fail('db:reset production ortamında çalıştırılamaz');
}
if (process.env['ORBIT_CONFIRM_RESET'] !== 'yes') {
  fail('db:reset yıkıcıdır; onaylamak için ORBIT_CONFIRM_RESET=yes ile çalıştır');
}

try {
  await withMigratorConnection(async (sql) => {
    cliLogger.info('DROP SCHEMA public CASCADE');
    // Yeni şemada PUBLIC için USAGE yoktur; uygulama rolü "permission denied for schema public" almasın.
    await sql.unsafe(
      'DROP SCHEMA public CASCADE; CREATE SCHEMA public; GRANT USAGE ON SCHEMA public TO PUBLIC;',
    );
    await migrateUp(sql, { dir: MIGRATIONS_DIR, logger: cliLogger });
  });
} catch (error) {
  fail(error);
}
