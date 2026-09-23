import type { Clock, Logger } from '@orbit/core';
import type { DbConnection } from '@orbit/db';

import type { IdentityRepository } from '../application/ports.js';
import { SESSION_PURGE_BATCH_SIZE, SESSION_PURGE_MAX_ROUNDS } from '../domain/session.js';

const DAY_MS = 24 * 60 * 60 * 1000;

export interface PurgeSessionsOptions {
  /** Süresi geçmiş / iptal edilmiş oturumların silinme yaşı. Varsayılan 30 gün. */
  retentionMs?: number;
  /** Tur (DELETE ifadesi) başına üst sınır (BL-49); varsayılan `SESSION_PURGE_BATCH_SIZE`. */
  batchSize?: number;
}

/**
 * Oturum temizliği (worker BullMQ job'u, günlük). RLS altında çapraz-tenant DELETE yok → global
 * `tenants` listesi okunur, her tenant için `db.tenant()` içinde silinir.
 */
export async function purgeExpiredSessions(
  deps: { repo: IdentityRepository; clock: Clock; log: Logger },
  db: DbConnection,
  options: PurgeSessionsOptions = {},
): Promise<{ tenants: number; deleted: number }> {
  const retentionMs = options.retentionMs ?? 30 * DAY_MS;
  const batchSize = options.batchSize ?? SESSION_PURGE_BATCH_SIZE;
  const before = new Date(deps.clock.now().getTime() - retentionMs);
  const tenants = await deps.repo.tenants.listActive(db.db);
  let deleted = 0;
  for (const tenant of tenants) {
    let count = 0;
    let rounds = 0;
    // Döngü BURADA: her tur kendi `db.tenant()` tx'inde → satır kilitleri ve xmin ufku tur başına serbest
    // kalır (0005'in agresif autovacuum'u ancak böyle iş görür) ve yarıda kesilen temizlik sonraki koşuda
    // kaldığı yerden devam eder (BL-49).
    for (; rounds < SESSION_PURGE_MAX_ROUNDS; rounds += 1) {
      const round = await db.tenant(tenant.id, (tx) =>
        deps.repo.sessions.purgeBatch(tx, before, batchSize),
      );
      count += round.deleted;
      if (round.done) break;
    }
    if (rounds >= SESSION_PURGE_MAX_ROUNDS) {
      deps.log.warn(
        { tenantId: tenant.id, count },
        'session purge hit the round cap; resuming next run',
      );
    }
    if (count > 0) deps.log.info({ tenantId: tenant.id, count }, 'purged sessions');
    deleted += count;
  }
  return { tenants: tenants.length, deleted };
}
