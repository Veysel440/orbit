import type { Clock, ConsumerDefinition, Logger, OutboxPort } from '@orbit/core';
import type { TenantTx } from '@orbit/db';

import type { AuthzCacheStore, AuthzRepository } from '../application/ports.js';
import { createCacheInvalidatorConsumer } from './cache-invalidator.consumer.js';
import { createReferentialCleanupConsumer } from './referential-cleanup.consumer.js';

export interface AuthzConsumersOptions {
  cache: AuthzCacheStore;
  clock: Clock;
  log: Logger;
  /** Varsayılan `orbit:authz` (api ile AYNI olmalı; testler kendi ön ekini verir). */
  keyPrefix?: string;
  genTtlSec?: number;
}

export const DEFAULT_KEY_PREFIX = 'orbit:authz';
/** K-19: 24 saat (eskiden 30 gün) — terk edilen gen anahtarı paylaşımlı Redis'te bir günde düşer; K7 `≥ l2TtlSec`. */
export const DEFAULT_GEN_TTL_SEC = 24 * 60 * 60;

/** Adaptörler dışarıdan: üretimde `createAuthzConsumers` (index.ts), testte `@orbit/authz/testing`. */
export function buildAuthzConsumers(
  options: AuthzConsumersOptions,
  adapters: { repo: AuthzRepository; outbox: OutboxPort<TenantTx> },
): ConsumerDefinition<TenantTx>[] {
  return [
    createCacheInvalidatorConsumer({
      cache: options.cache,
      clock: options.clock,
      log: options.log,
      keyPrefix: options.keyPrefix ?? DEFAULT_KEY_PREFIX,
      genTtlSec: options.genTtlSec ?? DEFAULT_GEN_TTL_SEC,
    }),
    createReferentialCleanupConsumer(adapters),
  ];
}
