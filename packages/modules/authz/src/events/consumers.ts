import type { Clock, ConsumerDefinition, Logger } from '@orbit/core';
import type { TenantTx } from '@orbit/db';

import type { AuthzCacheStore, AuthzRepository, OutboxPort } from '../application/ports.js';
import { createDrizzleAuthzRepository } from '../infrastructure/drizzle-authz-repository.js';
import { createOutboxAdapter } from '../infrastructure/outbox-adapter.js';
import { createCacheInvalidatorConsumer } from './cache-invalidator.consumer.js';
import { createReferentialCleanupConsumer } from './referential-cleanup.consumer.js';

export interface AuthzConsumersOptions {
  cache: AuthzCacheStore;
  clock: Clock;
  log: Logger;
  /** Varsayılan `orbit:authz` (api ile AYNI olmalı; testler kendi ön ekini verir). */
  keyPrefix?: string;
  genTtlSec?: number;
  /** Test: in-memory repo/outbox. */
  repo?: AuthzRepository;
  outbox?: OutboxPort;
}

export const DEFAULT_KEY_PREFIX = 'orbit:authz';
export const DEFAULT_GEN_TTL_SEC = 30 * 24 * 60 * 60;

/** apps/worker composition root: `consumers.push(...createAuthzConsumers({ cache, clock, log }))`. */
export function createAuthzConsumers(
  options: AuthzConsumersOptions,
): ConsumerDefinition<TenantTx>[] {
  const repo = options.repo ?? createDrizzleAuthzRepository();
  const outbox = options.outbox ?? createOutboxAdapter(options.clock);
  return [
    createCacheInvalidatorConsumer({
      cache: options.cache,
      clock: options.clock,
      log: options.log,
      keyPrefix: options.keyPrefix ?? DEFAULT_KEY_PREFIX,
      genTtlSec: options.genTtlSec ?? DEFAULT_GEN_TTL_SEC,
    }),
    createReferentialCleanupConsumer({ repo, outbox }),
  ];
}
