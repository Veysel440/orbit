/**
 * pnpm db:seed → geliştirme verisi. Faz 0'da tablo yok; Faz 1 (M7) ile birlikte
 * `src/seed/` altında tenant + kullanıcı + varsayılan roller eklenir.
 */
import { cliLogger, fail, withMigratorConnection } from './shared.js';

try {
  await withMigratorConnection(async (sql) => {
    const [row] = await sql<{ version: string }[]>`SELECT version()`;
    cliLogger.info(`bağlantı OK: ${row?.version ?? '?'}`);
    cliLogger.info('Faz 0: seed edilecek tablo yok (M7 ile gelir)');
  });
} catch (error) {
  fail(error);
}
