/**
 * pnpm db:reset → `public` şemasını sıfırdan kurar ve tüm migration'ları uygular.
 *
 * YIKICI. CLAUDE.md gereği onaysız çalıştırılmaz; ek güvenlik olarak
 * `ORBIT_CONFIRM_RESET=yes` ortam değişkeni şarttır ve prod'da çalışmaz.
 */
import { migrateUp } from '../migrations/runner.js';
import { MIGRATIONS_DIR } from '../paths.js';
import { cliLogger, fail, withConnection } from './shared.js';

if (process.env['NODE_ENV'] === 'production') {
  fail('db:reset production ortamında çalıştırılamaz');
}
if (process.env['ORBIT_CONFIRM_RESET'] !== 'yes') {
  fail('db:reset yıkıcıdır; onaylamak için ORBIT_CONFIRM_RESET=yes ile çalıştır');
}

try {
  await withConnection(async (sql) => {
    cliLogger.info('DROP SCHEMA public CASCADE');
    await sql.unsafe('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    await migrateUp(sql, { dir: MIGRATIONS_DIR, logger: cliLogger });
  });
} catch (error) {
  fail(error);
}
