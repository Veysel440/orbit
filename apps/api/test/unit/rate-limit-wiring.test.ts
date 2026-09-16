import { Redis } from 'ioredis';
import { describe, expect, it } from 'vitest';

import { loadConfig } from '../../src/config.js';
import { policyFromConfig, wireRateLimit } from '../../src/rate-limit/wiring.js';

const config = loadConfig({
  DATABASE_URL: 'postgresql://orbit_app:orbit_app@localhost:5433/orbit_dev',
  REDIS_URL: 'redis://localhost:6379',
  AUTH_SECRET: 'a'.repeat(32),
  AUTH_DEV_LOGIN: 'true',
  RATE_LIMIT_READ: '10:2',
  RATE_LIMIT_ENABLED: 'false',
});

describe('rate limit wiring (composition root)', () => {
  it('policyFromConfig maps the five RATE_LIMIT_* entries onto the policy shape', () => {
    expect(policyFromConfig(config)).toEqual({
      auth: { perMinute: 5, burst: 5 },
      read: { perMinute: 10, burst: 2 },
      write: { perMinute: 120, burst: 30 },
      admin: { perMinute: 60, burst: 20 },
      tenant: { perMinute: 3000, burst: 500 },
    });
  });

  it('wireRateLimit: Redis limiter primary, in-memory fallback, enabled flag from config (no connection is opened)', () => {
    // Arrange — lazyConnect: istemci oluşturmak bağlantı açmaz (unit'te I/O yok)
    const redis = new Redis('redis://127.0.0.1:1', {
      lazyConnect: true,
      enableOfflineQueue: false,
    });
    try {
      // Act
      const options = wireRateLimit(config, redis);
      // Assert
      expect(options.policy).toEqual(policyFromConfig(config));
      expect(options.enabled).toBe(false);
      expect(typeof options.limiter.check).toBe('function');
      expect(typeof options.fallback?.check).toBe('function');
      expect(options.limiter).not.toBe(options.fallback);
      expect(redis.status).toBe('wait');
    } finally {
      redis.disconnect();
    }
  });
});
