import { err, gcraPolicy, ok, type GcraPolicy, type Result } from '@orbit/core';
import type { RateLimitGroup } from '@orbit/contracts';

/** Bir grubun politikası: pencere başına sürdürülebilir istek + burst (ADR-0006 §3). */
export interface GroupLimit {
  readonly perMinute: number;
  readonly burst: number;
}

/** Politika penceresi — `RateLimit-Policy` başlığındaki `w=` ve GCRA `periodMs` tek kaynaktan. */
export const RATE_LIMIT_WINDOW_MS = 60_000;

/** Politika yuvası: dört grup + tenant toplamı. */
export type PolicySlot = RateLimitGroup | 'tenant';

export type RateLimitPolicy = Readonly<Record<PolicySlot, GroupLimit>>;

export const DEFAULT_RATE_LIMIT_POLICY: RateLimitPolicy = {
  auth: { perMinute: 5, burst: 5 },
  read: { perMinute: 600, burst: 100 },
  write: { perMinute: 120, burst: 30 },
  admin: { perMinute: 60, burst: 20 },
  tenant: { perMinute: 3000, burst: 500 },
};

const LIMIT_SPEC_RE = /^(\d{1,7}):(\d{1,7})$/;

/** Env biçimi `<dk başına>:<burst>` (ör. `600:100`). */
export function parseGroupLimit(text: string): Result<GroupLimit, string> {
  const match = LIMIT_SPEC_RE.exec(text.trim());
  if (!match) return err(`rate limit biçimi "<dk>:<burst>" olmalı, verilen: "${text}"`);
  const perMinute = Number(match[1]);
  const burst = Number(match[2]);
  if (perMinute < 1 || burst < 1) return err(`rate limit değerleri ≥ 1 olmalı: "${text}"`);
  return ok({ perMinute, burst });
}

export function toGcra(limit: GroupLimit): GcraPolicy {
  return gcraPolicy({ rate: limit.perMinute, periodMs: RATE_LIMIT_WINDOW_MS, burst: limit.burst });
}

/** Fallback (instance-yerel) politikası: tüm değerler `factor` ile ölçeklenir, en az 1. */
export function scalePolicy(policy: RateLimitPolicy, factor: number): RateLimitPolicy {
  const scale = (limit: GroupLimit): GroupLimit => ({
    perMinute: Math.max(1, Math.ceil(limit.perMinute * factor)),
    burst: Math.max(1, Math.ceil(limit.burst * factor)),
  });
  return {
    auth: scale(policy.auth),
    read: scale(policy.read),
    write: scale(policy.write),
    admin: scale(policy.admin),
    tenant: scale(policy.tenant),
  };
}

export interface CompiledLimit {
  readonly limit: GroupLimit;
  readonly gcra: GcraPolicy;
}

export type CompiledPolicy = Readonly<Record<PolicySlot, CompiledLimit>>;

/** Boot'ta bir kez: doğrulama + GCRA parametreleri; istek yolunda yeniden hesap yok. */
export function compilePolicy(policy: RateLimitPolicy): CompiledPolicy {
  const compile = (limit: GroupLimit): CompiledLimit => ({ limit, gcra: toGcra(limit) });
  return {
    auth: compile(policy.auth),
    read: compile(policy.read),
    write: compile(policy.write),
    admin: compile(policy.admin),
    tenant: compile(policy.tenant),
  };
}
