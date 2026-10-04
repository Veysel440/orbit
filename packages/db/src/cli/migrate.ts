/**
 * pnpm db:migrate                → bekleyen migration'ları uygula
 * pnpm db:migrate down [N]       → son N (varsayılan 1) migration'ı geri al
 * pnpm db:migrate status         → uygulanan / bekleyen listesi; uygulandıktan sonra değişmiş dosya → çıkış 1
 *
 * up/down uygulanmış bir dosyanın checksum'ı tutmuyorsa hiçbir ifade koşturmadan reddeder (BL-177).
 */
import { ValidationError } from '@orbit/core';
import { migrateDown, migrateUp, migrationStatus } from '../migrations/runner.js';
import { MIGRATIONS_DIR } from '../paths.js';
import { renderStatus } from './migrate-core.js';
import { cliLogger, fail, withMigratorConnection } from './shared.js';

const [command = 'up', arg] = process.argv.slice(2);

try {
  await withMigratorConnection(async (sql) => {
    switch (command) {
      case 'up':
        await migrateUp(sql, { dir: MIGRATIONS_DIR, logger: cliLogger });
        break;
      case 'down': {
        const steps = arg === undefined ? 1 : Number.parseInt(arg, 10);
        await migrateDown(sql, { dir: MIGRATIONS_DIR, logger: cliLogger, steps });
        break;
      }
      case 'status': {
        const { lines, error } = renderStatus(await migrationStatus(sql, { dir: MIGRATIONS_DIR }));
        for (const line of lines) cliLogger.info(line);
        if (error) throw error;
        break;
      }
      default:
        throw new ValidationError(`bilinmeyen komut: ${command} (up | down [N] | status)`);
    }
  });
} catch (error) {
  fail(error);
}
