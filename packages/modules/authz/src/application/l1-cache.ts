import type { Clock } from '@orbit/core';

/**
 * L1: process içi, TTL'li, sınırlı Map (plan §7.5). Ekleme sırasına göre tahliye (Map iterasyonu),
 * LRU değil — liste uçlarında aynı istek içinde N kez `can()` bu katmandan döner. `ttlMs = 0` → devre dışı.
 */
export interface L1CacheOptions {
  ttlMs: number;
  maxEntries: number;
}

export class L1Cache<T> {
  private readonly entries = new Map<string, { value: T; storedAtMs: number }>();
  private readonly options: L1CacheOptions;

  /** `options` canlı referanstır (deps.l1): ölçüm/test için TTL çalışma zamanında değiştirilebilir. */
  constructor(
    private readonly clock: Clock,
    options: L1CacheOptions | number,
    maxEntries?: number,
  ) {
    this.options =
      typeof options === 'number' ? { ttlMs: options, maxEntries: maxEntries ?? 20_000 } : options;
  }

  get(key: string): T | undefined {
    if (this.options.ttlMs <= 0) return undefined;
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (this.clock.now().getTime() - entry.storedAtMs >= this.options.ttlMs) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.value;
  }

  set(key: string, value: T): void {
    if (this.options.ttlMs <= 0) return;
    if (this.entries.has(key)) this.entries.delete(key);
    while (this.entries.size >= this.options.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    this.entries.set(key, { value, storedAtMs: this.clock.now().getTime() });
  }

  delete(key: string): void {
    this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}
