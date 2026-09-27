/**
 * pnpm db:migrate                → bekleyen migration'ları uygula
 * pnpm db:migrate down [N]       → son N (varsayılan 1) migration'ı geri al
 * pnpm db:migrate status         → uygulanan / bekleyen listesi
 */
import { ValidationError } from '@orbit/core';
import { migrateDown, migrateUp, migrationStatus } from '../migrations/runner.js';
import { MIGRATIONS_DIR } from '../paths.js';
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
        const status = await migrationStatus(sql, { dir: MIGRATIONS_DIR });
        for (const m of status.applied) cliLogger.info(`applied  ${m.fileName}`);
        for (const m of status.pending) cliLogger.info(`pending  ${m.fileName}`);
        cliLogger.info(`${status.applied.length} applied, ${status.pending.length} pending`);
        break;
      }
      default:
        throw new ValidationError(`bilinmeyen komut: ${command} (up | down [N] | status)`);
    }
  });
} catch (error) {
  fail(error);
}
