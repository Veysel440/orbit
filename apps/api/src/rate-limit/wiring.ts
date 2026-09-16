import type { Redis } from 'ioredis';

import type { ApiConfig } from '../config.js';
import type { RateLimitOptions } from '../plugins/rate-limit.js';
import { createMemoryRateLimiter } from './memory-rate-limiter.js';
import type { RateLimitPolicy } from './policy.js';
import { createRedisRateLimiter } from './redis-rate-limiter.js';

export function policyFromConfig(config: ApiConfig): RateLimitPolicy {
  return {
    auth: config.RATE_LIMIT_AUTH,
    read: config.RATE_LIMIT_READ,
    write: config.RATE_LIMIT_WRITE,
    admin: config.RATE_LIMIT_ADMIN,
    tenant: config.RATE_LIMIT_TENANT,
  };
}

/** Composition root: Redis (fail-fast istemci) birincil, in-memory yedek (ADR-0006 §3). */
export function wireRateLimit(config: ApiConfig, redis: Redis): Omit<RateLimitOptions, 'clock'> {
  return {
    policy: policyFromConfig(config),
    limiter: createRedisRateLimiter(redis),
    fallback: createMemoryRateLimiter(),
    enabled: config.RATE_LIMIT_ENABLED,
  };
}
