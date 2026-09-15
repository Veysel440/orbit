import type { Clock, Logger } from '@orbit/core';
import type { DbConnection } from '@orbit/db';

import type { IdentityRepository } from '../application/ports.js';

const DAY_MS = 24 * 60 * 60 * 1000;

export interface PurgeSessionsOptions {
  /** Süresi geçmiş / iptal edilmiş oturumların silinme yaşı. Varsayılan 30 gün. */
  retentionMs?: number;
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
  const before = new Date(deps.clock.now().getTime() - retentionMs);
  const tenants = await deps.repo.tenants.listActive(db.db);
  let deleted = 0;
  for (const tenant of tenants) {
    const count = await db.tenant(tenant.id, (tx) => deps.repo.sessions.purge(tx, before));
    if (count > 0) deps.log.info({ tenantId: tenant.id, count }, 'purged sessions');
    deleted += count;
  }
  return { tenants: tenants.length, deleted };
}
