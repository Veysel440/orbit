import {
  defineConsumer,
  uuidv7,
  type Clock,
  type ConsumerDefinition,
  type Logger,
} from '@orbit/core';
import { AUTHZ_EVENTS, IDENTITY_EVENTS } from '@orbit/contracts';
import type { TenantTx } from '@orbit/db';

import { cacheKeys } from '../application/cache-keys.js';
import type { AuthzCacheStore } from '../application/ports.js';
import { PROJECT_EVENTS, gensForEvent, type GenTarget } from '../domain/invalidation.js';

export interface CacheInvalidatorDeps {
  cache: AuthzCacheStore;
  clock: Clock;
  log: Logger;
  keyPrefix: string;
  genTtlSec: number;
}

export const CACHE_INVALIDATOR_NAME = 'authz.cache-invalidator';

/**
 * `authz.cache-invalidator` (plan §8.2): event → gen token'larını yeniler (§7.5 tablosu, domain/invalidation).
 * Redis yan etkisi tx dışı; retry'da tekrar SET zararsız (ekstra miss). Redis kesintisi → fırlatır → runner
 * retry → DLQ; staleness üst sınırı L2 TTL (belgelenmiş kabul). Bozuk payload fırlatmaz: tenant gen'i + WARN.
 */
export function createCacheInvalidatorConsumer(
  deps: CacheInvalidatorDeps,
): ConsumerDefinition<TenantTx> {
  const keys = cacheKeys(deps.keyPrefix);
  const keyFor = (tenantId: string, target: GenTarget): string => {
    switch (target.kind) {
      case 't':
        return keys.genTenant(tenantId);
      case 'u':
        return keys.genUser(tenantId, target.userId);
      case 'p':
        return keys.genProject(tenantId, target.projectId);
      case 'b':
        return keys.genBrowse(tenantId);
    }
  };

  return defineConsumer<TenantTx>({
    name: CACHE_INVALIDATOR_NAME,
    eventTypes: [
      AUTHZ_EVENTS.changed,
      IDENTITY_EVENTS.memberUpdated,
      IDENTITY_EVENTS.memberRemoved,
      IDENTITY_EVENTS.groupMembersChanged,
      IDENTITY_EVENTS.groupDeleted,
      PROJECT_EVENTS.updated,
      PROJECT_EVENTS.deleted,
    ],
    async handle(event, ctx) {
      const { targets, malformed } = gensForEvent(event.eventType, event.payload);
      if (malformed) {
        // BL-92: sessiz kayıp yok — tenant gen'i yenilenir; log'a payload değeri girmez (yalnızca zarf alanları)
        ctx.log.warn(
          { eventId: event.eventId, eventType: event.eventType, tenantId: event.tenantId },
          "authz: event payload'ı sözleşmeye uymuyor; tenant gen'i yenileniyor",
        );
      }
      if (targets.length === 0) {
        ctx.log.debug(
          { eventId: event.eventId, eventType: event.eventType },
          'authz: invalidation yok',
        );
        return;
      }
      // tek pipeline: group_members.changed ≤ 500 kullanıcı → 1 RTT (perf review #11)
      await deps.cache.setMany(
        targets.map((target) => ({
          key: keyFor(event.tenantId, target),
          value: uuidv7(),
          ttlSec: deps.genTtlSec,
        })),
      );
      ctx.log.debug(
        { eventId: event.eventId, eventType: event.eventType, targets: targets.length },
        "authz: gen token'ları yenilendi",
      );
    },
  });
}
