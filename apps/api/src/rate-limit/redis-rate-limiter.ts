import { createHash } from 'node:crypto';

import { gcraEmissionIntervalMs, gcraToleranceMs } from '@orbit/core';
import type { Redis } from 'ioredis';

import type { RateLimitKey, RateLimitOutcome, RateLimiter } from './limiter.js';

/**
 * GCRA Lua betiği (ADR-0006 §2) — `packages/core/src/algo/gcra.ts` ile aynı formül; eşdeğerlik
 * `apps/api/test/integration/rate-limit-redis.test.ts` diferansiyel testiyle korunur.
 *   KEYS[i]           limiter anahtarları (aktör, tenant, ip)
 *   ARGV[1]           now (epoch ms; API'nin Clock'u — deterministik, FixedClock ile test edilebilir)
 *   ARGV[2i], [2i+1]  T_i (emisyon aralığı, TAM SAYI ms — çekirdek yukarı yuvarlar), τ_i (tolerans ms)
 * Tüm aritmetik tam sayı ms (< 2^53); TAT tam sayı olarak saklanır. Hepsi izin veriyorsa her anahtara yeni
 * TAT yazılır (PX = TAT − now; geçmişte kalan TAT anlamsız → anahtar kendiliğinden düşer). Biri reddediyorsa
 * hiçbiri değişmez. Dönüş: { allowed(0|1), index(1-based), retryAfterMs, remaining, resetMs } — tam sayılar
 * (Redis Lua sayı→integer dönüşümü kesirleri atar; ceil/floor betikte yapılır).
 */
export const GCRA_LUA = `
local now = tonumber(ARGV[1])
local n = #KEYS
local newTats = {}
local minRemaining = nil
local minIdx = 1
local resetAt = now
for i = 1, n do
  local T = tonumber(ARGV[2 * i])
  local tau = tonumber(ARGV[2 * i + 1])
  local tat = tonumber(redis.call('GET', KEYS[i]))
  if tat == nil then tat = 0 end
  if now < tat - tau then
    local retryAfter = math.ceil(tat - tau - now)
    if retryAfter < 1 then retryAfter = 1 end
    return { 0, i, retryAfter, 0, math.ceil(tat - now) }
  end
  local base = tat
  if now > base then base = now end
  local newTat = base + T
  newTats[i] = newTat
  local remaining = math.floor((now + tau - newTat) / T) + 1
  if remaining < 0 then remaining = 0 end
  if minRemaining == nil or remaining < minRemaining then
    minRemaining = remaining
    minIdx = i
    resetAt = newTat
  end
end
for i = 1, n do
  local ttl = math.ceil(newTats[i] - now)
  if ttl < 1 then ttl = 1 end
  redis.call('SET', KEYS[i], string.format('%.0f', newTats[i]), 'PX', ttl)
end
return { 1, minIdx, 0, minRemaining, math.ceil(resetAt - now) }
`;

const GCRA_SHA = createHash('sha1').update(GCRA_LUA).digest('hex');

type LuaReply = [number, number, number, number, number];

function isNoScript(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith('NOSCRIPT');
}

/**
 * Redis adaptörü — `EVALSHA`, ilk çağrıda (ya da Redis yeniden başlayınca) `NOSCRIPT` → `EVAL`.
 * İstemci fail-fast olmalı (`createApiRedis`): kesintide hata anında fırlar, plugin fallback'e düşer.
 */
export function createRedisRateLimiter(redis: Redis): RateLimiter {
  return {
    async check(keys, nowMs) {
      if (keys.length === 0) {
        return { allowed: true, index: 0, retryAfterMs: 0, remaining: 0, resetMs: 0 };
      }
      const args = buildArgs(keys, nowMs);
      let reply: unknown;
      try {
        reply = await redis.evalsha(GCRA_SHA, keys.length, ...args);
      } catch (error) {
        if (!isNoScript(error)) throw error;
        reply = await redis.eval(GCRA_LUA, keys.length, ...args);
      }
      return toOutcome(reply);
    },
  };
}

function buildArgs(keys: readonly RateLimitKey[], nowMs: number): (string | number)[] {
  const args: (string | number)[] = keys.map((k) => k.key);
  args.push(String(nowMs));
  for (const entry of keys) {
    args.push(String(gcraEmissionIntervalMs(entry.policy)), String(gcraToleranceMs(entry.policy)));
  }
  return args;
}

function toOutcome(reply: unknown): RateLimitOutcome {
  if (!Array.isArray(reply) || reply.length !== 5 || reply.some((v) => typeof v !== 'number')) {
    throw new Error('gcra lua: beklenmeyen yanıt');
  }
  const [allowed, index, retryAfterMs, remaining, resetMs] = reply as LuaReply;
  return {
    allowed: allowed === 1,
    index: index - 1,
    retryAfterMs,
    remaining,
    resetMs,
  };
}
