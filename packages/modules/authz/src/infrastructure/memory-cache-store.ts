import type { Clock } from '@orbit/core';

import type { AuthzCacheStore } from '../application/ports.js';

export interface MemoryCacheStore extends AuthzCacheStore {
  /** Test: tüm anahtarlar (TTL süzgeci uygulanır). */
  keys(): string[];
  get(key: string): string | null;
  clear(): void;
  /** Test: bir sonraki N çağrıyı verilen hatayla düşür (Redis kesintisi simülasyonu). */
  failNext(times: number, error?: Error): void;
  /** Test: her çağrıdan önce koşan kanca (yarış senaryoları: hesap sırasında gen bump). */
  onCall?: (op: 'mget' | 'set' | 'setIfAbsent' | 'readWithGens', key: string) => void;
  /** Test: çağrı sayaçları. */
  readonly calls: { mget: number; set: number; setIfAbsent: number; readWithGens: number };
}

/**
 * In-memory L2 adaptörü (unit test + Redis'siz fallback). Anlambilim ioredis adaptörüyle birebir:
 * TTL saniye, `setIfAbsent` = SET NX GET, `readWithGens` = pipeline [MGET gens; GET data].
 */
export function createMemoryCacheStore(clock: Clock): MemoryCacheStore {
  const store = new Map<string, { value: string; expiresAtMs: number }>();
  let pendingFailures = 0;
  let failure: Error = new Error('cache unavailable (simulated)');
  const calls = { mget: 0, set: 0, setIfAbsent: 0, readWithGens: 0 };

  const live = (key: string): string | null => {
    const entry = store.get(key);
    if (!entry) return null;
    if (entry.expiresAtMs <= clock.now().getTime()) {
      store.delete(key);
      return null;
    }
    return entry.value;
  };
  const put = (key: string, value: string, ttlSec: number): void => {
    store.set(key, { value, expiresAtMs: clock.now().getTime() + ttlSec * 1000 });
  };
  const gate = (op: keyof typeof calls, key: string): void => {
    calls[op] += 1;
    api.onCall?.(op, key);
    if (pendingFailures > 0) {
      pendingFailures -= 1;
      throw failure;
    }
  };

  const api: MemoryCacheStore = {
    calls,
    async mget(keys) {
      gate('mget', keys[0] ?? '');
      return keys.map(live);
    },
    async set(key, value, ttlSec) {
      gate('set', key);
      put(key, value, ttlSec);
    },
    async setMany(entries) {
      gate('set', entries[0]?.key ?? '');
      for (const entry of entries) put(entry.key, entry.value, entry.ttlSec);
    },
    async setIfAbsent(key, value, ttlSec) {
      gate('setIfAbsent', key);
      const current = live(key);
      if (current !== null) return current;
      put(key, value, ttlSec);
      return value;
    },
    async readWithGens(dataKey, genKeys) {
      gate('readWithGens', dataKey);
      return { data: live(dataKey), gens: genKeys.map(live) };
    },
    keys: () => [...store.keys()].filter((key) => live(key) !== null),
    get: live,
    clear: () => store.clear(),
    failNext(times, error) {
      pendingFailures = times;
      if (error) failure = error;
    },
  };
  return api;
}
