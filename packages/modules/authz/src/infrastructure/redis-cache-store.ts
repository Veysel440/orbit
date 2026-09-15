import type { Redis } from 'ioredis';

import type { AuthzCacheStore } from '../application/ports.js';

/**
 * ioredis adaptörü (plan §7.4/§7.5). Hatalar fırlatılır; effective-loader fail-safe davranır.
 * API tarafında istemci fail-fast ayarlı olmalı (`enableOfflineQueue: false`, `commandTimeout` ~50 ms,
 * `maxRetriesPerRequest: 1`) — aksi halde ioredis komutları kuyruklar ve istek asılı kalır.
 */
export function createRedisCacheStore(redis: Redis): AuthzCacheStore {
  return {
    async mget(keys) {
      if (keys.length === 0) return [];
      return redis.mget(...keys);
    },
    async set(key, value, ttlSec) {
      await redis.set(key, value, 'EX', ttlSec);
    },
    async setMany(entries) {
      if (entries.length === 0) return;
      const pipeline = redis.pipeline();
      for (const entry of entries) pipeline.set(entry.key, entry.value, 'EX', entry.ttlSec);
      const results = await pipeline.exec();
      if (!results) throw new Error('redis pipeline returned no results');
      for (const [error] of results) if (error) throw error;
    },
    async setIfAbsent(key, value, ttlSec) {
      // SET key value EX ttl NX GET → mevcut değer (null ise yeni yazıldı)
      const previous = await redis.set(key, value, 'EX', ttlSec, 'NX', 'GET');
      return previous ?? value;
    },
    async readWithGens(dataKey, genKeys) {
      const pipeline = redis.pipeline();
      if (genKeys.length > 0) pipeline.mget(...genKeys);
      pipeline.get(dataKey);
      const results = await pipeline.exec();
      if (!results) throw new Error('redis pipeline returned no results');
      for (const [error] of results) if (error) throw error;
      const gens =
        genKeys.length > 0 ? ((results[0]?.[1] as (string | null)[] | undefined) ?? []) : [];
      const data = (results[results.length - 1]?.[1] as string | null | undefined) ?? null;
      return { data, gens };
    },
  };
}
