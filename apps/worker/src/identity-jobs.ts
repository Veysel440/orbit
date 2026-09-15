import type { DbConnection } from '@orbit/db';
import { createDrizzleIdentityRepository, purgeExpiredSessions } from '@orbit/identity';

import type { HandlerRegistry, JobHandler } from './jobs.js';

export const IDENTITY_JOBS = {
  purgeSessions: 'identity.purge-sessions',
} as const;

/** Günlük 03:00 UTC (BullMQ job scheduler; main.ts `upsertJobScheduler`). */
export const PURGE_SESSIONS_CRON = '0 3 * * *';

/**
 * identity zamanlanmış işleri (M7 identity planı §10): süresi geçmiş/iptal oturumların temizliği.
 * RLS altında tenant tenant yürür (`purgeExpiredSessions`); modül örneği gerektirmez, yalnızca repository.
 */
export function createIdentityJobHandlers(deps: { db: DbConnection }): HandlerRegistry {
  const repo = createDrizzleIdentityRepository();
  const purge: JobHandler<unknown, { tenants: number; deleted: number }> = async (_job, ctx) =>
    purgeExpiredSessions(
      { repo, clock: ctx.clock, log: { ...ctx.log, debug: () => undefined } },
      deps.db,
    );
  return { [IDENTITY_JOBS.purgeSessions]: purge as JobHandler };
}
