import type { GcraPolicy } from '@orbit/core';

/** Tek karar içinde birlikte denetlenen anahtar (aktör, tenant, ip). */
export interface RateLimitKey {
  readonly key: string;
  readonly policy: GcraPolicy;
}

export interface RateLimitOutcome {
  readonly allowed: boolean;
  /** Karara damgasını vuran anahtarın indeksi: redde reddeden; izinde en az kalanı olan. */
  readonly index: number;
  readonly retryAfterMs: number;
  readonly remaining: number;
  readonly resetMs: number;
}

/**
 * Rate limiter port'u (ADR-0006 §2): tüm anahtarlar izin veriyorsa hepsi tüketilir, biri reddediyorsa
 * hiçbiri değişmez (atomik). Hatalar fırlatılır; plugin fail-open/fail-closed politikasını uygular.
 */
export interface RateLimiter {
  check(keys: readonly RateLimitKey[], nowMs: number): Promise<RateLimitOutcome>;
}
