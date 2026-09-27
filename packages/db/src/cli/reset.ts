/**
 * pnpm db:reset → `public` şemasını sıfırdan kurar ve tüm migration'ları uygular.
 *
 * YIKICI. CLAUDE.md gereği onaysız çalıştırılmaz: `ORBIT_CONFIRM_RESET=yes` **kabuk ortamından** şart (`.env`'deki
 * değer onay sayılmaz), NODE_ENV yalnızca development/test, hedef bağlantının gerçek `current_database()`'i dev/test
 * deseninde olmalı — guard'lar `reset-core.ts`'te (K-10).
 */
import { loadDotEnv } from '@orbit/core';

import { assertResetEnv, resetDatabase, type ResetEnv } from './reset-core.js';
import { cliLogger, fail, withMigratorConnection } from './shared.js';

// onay yalnızca kabuk ortamından: `.env` yüklenmeden ÖNCE okunur (dosyaya yazılan satır kalıcı onay olmasın)
const shellConfirm = process.env['ORBIT_CONFIRM_RESET'];
loadDotEnv();
const env: ResetEnv = { NODE_ENV: process.env['NODE_ENV'], ORBIT_CONFIRM_RESET: shellConfirm };

try {
  // bağlanmadan önce: NODE_ENV / onay (bağlantı sonrası hedef adı `resetDatabase` doğrular)
  assertResetEnv(env);
  await withMigratorConnection((sql) => resetDatabase(sql, env, cliLogger));
} catch (error) {
  fail(error);
}
