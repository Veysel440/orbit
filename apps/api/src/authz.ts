import { systemClock, type Logger } from '@orbit/core';
import {
  createAuthz,
  createRedisCacheStore,
  createStubProjectsPort,
  type AuthzCacheStore,
  type AuthzModule,
} from '@orbit/authz';
import type { IdentityModule } from '@orbit/identity';
import { Redis } from 'ioredis';

import type { ApiConfig } from './config.js';

export interface AuthzWiringOptions {
  config: ApiConfig;
  log: Logger;
  identity: IdentityModule;
  /** Test: in-memory cache store (Redis'siz). Verilmezse `createApiRedis(config)` ile fail-fast istemci. */
  cache?: AuthzCacheStore;
  /** Paylaşılan istemci (kapanışta `quit()` çağıran taraf sahibidir). */
  redis?: Redis;
}

/**
 * API tarafı Redis istemcisi — FAIL-FAST (plan §7.5): `enableOfflineQueue: false` (komutlar kuyruklanmaz, istek
 * asılı kalmaz), `commandTimeout` = `REDIS_COMMAND_TIMEOUT_MS` (varsayılan 50 ms), `maxRetriesPerRequest: 1`.
 * Kesintide authz DB'den hesaplar (fail-safe).
 */
export function createApiRedis(config: ApiConfig): Redis {
  return new Redis(config.REDIS_URL, {
    enableOfflineQueue: false,
    commandTimeout: config.REDIS_COMMAND_TIMEOUT_MS,
    maxRetriesPerRequest: 1,
    lazyConnect: true,
  });
}

/** Config + identity → authz modülü (composition root yardımcısı). Projects port'u M1 gelene kadar stub. */
export function wireAuthz(options: AuthzWiringOptions): AuthzModule {
  const { config, log, identity } = options;
  const cache = options.cache ?? createRedisCacheStore(options.redis ?? createApiRedis(config));
  return createAuthz({
    clock: systemClock,
    log,
    cache,
    identity: identity.readPort,
    projects: createStubProjectsPort(),
    l1: { ttlMs: 500, maxEntries: 20_000 },
    options: { hideAsNotFound: true },
  });
}
