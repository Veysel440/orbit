import { gcraDecide, type GcraDecision } from '@orbit/core';

import type { RateLimiter, RateLimitOutcome } from './limiter.js';

export interface MemoryRateLimiterOptions {
  /** Anahtar sayısı üst sınırı; aşınca en eski eklenen düşer (Map ekleme sırası). */
  maxEntries?: number;
}

const TRIVIALLY_ALLOWED: RateLimitOutcome = {
  allowed: true,
  index: 0,
  retryAfterMs: 0,
  remaining: 0,
  resetMs: 0,
};

/**
 * Instance-yerel GCRA (ADR-0006 §3 fallback; unit testlerde birincil). Birden çok API instance'ında
 * limit N× gevşer — bu yüzden yalnızca Redis kesintisinde ve ölçeklenmiş politikayla kullanılır.
 * Süresi geçen TAT'lar (tat ≤ now) okunduğunda silinir; bellek `maxEntries` ile sınırlıdır.
 * Port sözleşmesi Redis adaptörüyle aynı: boş liste → izin, all-or-nothing, index = en sıkı anahtar.
 */
export function createMemoryRateLimiter(options: MemoryRateLimiterOptions = {}): RateLimiter & {
  size(): number;
} {
  const maxEntries = options.maxEntries ?? 50_000;
  const tats = new Map<string, number>();

  return {
    size: () => tats.size,
    async check(keys, nowMs) {
      if (keys.length === 0) return TRIVIALLY_ALLOWED;

      const decisions: GcraDecision[] = [];
      for (const [i, entry] of keys.entries()) {
        const stored = tats.get(entry.key);
        const tat = stored !== undefined && stored > nowMs ? stored : 0;
        if (stored !== undefined && stored <= nowMs) tats.delete(entry.key);
        const decision = gcraDecide(tat, nowMs, entry.policy);
        if (!decision.allowed) {
          return {
            allowed: false,
            index: i,
            retryAfterMs: decision.retryAfterMs,
            remaining: 0,
            resetMs: decision.resetMs,
          };
        }
        decisions.push(decision);
      }

      let tightest = 0;
      for (const [i, entry] of keys.entries()) {
        const decision = decisions[i]!;
        tats.delete(entry.key); // yeniden ekleme → Map sonuna (en yeni), tahliye sırası korunur
        tats.set(entry.key, decision.newTat);
        if (decision.remaining < decisions[tightest]!.remaining) tightest = i;
      }
      while (tats.size > maxEntries) {
        const oldest = tats.keys().next().value;
        if (oldest === undefined) break;
        tats.delete(oldest);
      }
      const winner = decisions[tightest]!;
      return {
        allowed: true,
        index: tightest,
        retryAfterMs: 0,
        remaining: winner.remaining,
        resetMs: winner.resetMs,
      };
    },
  };
}
