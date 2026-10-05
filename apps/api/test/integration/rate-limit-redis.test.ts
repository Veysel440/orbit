import { createHash } from 'node:crypto';

import { FixedClock, gcraDecide, gcraPolicy, uuidv7 } from '@orbit/core';
import { resolveTestRedisUrl } from '@orbit/db/testing';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { RateLimitKey, RateLimitOutcome, RateLimiter } from '../../src/rate-limit/limiter.js';
import { createMemoryRateLimiter } from '../../src/rate-limit/memory-rate-limiter.js';
import { GCRA_LUA, createRedisRateLimiter } from '../../src/rate-limit/redis-rate-limiter.js';

/**
 * Gerçek Redis (compose :6379) — ADR-0006 "Doğrulama / Lua". Anahtarlar `orbit-test:<uuidv7>:rl` ön ekiyle
 * izole; kapanışta SCAN + DEL. DB kullanılmaz (globalSetup yine de orbit_test_api'yi kurar; zararsız).
 * Zaman `FixedClock` — `now` API'den gelir, Redis'in saati kullanılmaz (yalnızca PX süresi gerçek zamandır).
 */

/** T = 1000 ms, burst 5 → τ = 4000 ms. */
const ACTOR = gcraPolicy({ rate: 60, periodMs: 60_000, burst: 5 });
/** T = 1000 ms, burst 1 → τ = 0. */
const TENANT = gcraPolicy({ rate: 60, periodMs: 60_000, burst: 1 });

const GCRA_SHA = createHash('sha1').update(GCRA_LUA).digest('hex');

function fastFailClient(url: string): Redis {
  const client = new Redis(url, {
    enableOfflineQueue: false,
    commandTimeout: 500,
    maxRetriesPerRequest: 1,
    lazyConnect: true,
  });
  client.on('error', () => undefined);
  return client;
}

/** Deterministik sözde-rastgele (test tekrarlanabilir; Math.random yok). */
function lcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 2 ** 32;
  };
}

function percentile(samplesMs: number[], p: number): number {
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index] ?? 0;
}

describe('redis rate limiter (GCRA Lua, real Redis)', () => {
  const clock = new FixedClock('2026-09-15T10:00:00.000Z');
  const now = () => clock.now().getTime();
  const prefix = `orbit-test:${uuidv7()}:rl`;
  const key = (name: string) => `${prefix}:${name}`;
  let redis: Redis;
  let limiter: RateLimiter;

  beforeAll(async () => {
    redis = fastFailClient(resolveTestRedisUrl());
    await redis.connect();
    limiter = createRedisRateLimiter(redis);
  });

  afterAll(async () => {
    const found: string[] = [];
    let cursor = '0';
    do {
      const [next, batch] = await redis.scan(cursor, 'MATCH', `${prefix}:*`, 'COUNT', 500);
      cursor = next;
      found.push(...batch);
    } while (cursor !== '0');
    if (found.length > 0) await redis.del(...found);
    redis.disconnect();
  });

  it('(a) 100 parallel checks on one key with burst 20: exactly 20 allowed (distinct remaining 19…0), 80 rejected with retryAfterMs ≥ 1', async () => {
    // Arrange — T = 3000 ms
    const policy = gcraPolicy({ rate: 20, periodMs: 60_000, burst: 20 });
    const keys: RateLimitKey[] = [{ key: key('parallel'), policy }];
    const t0 = now();

    // Act
    const results = await Promise.allSettled(
      Array.from({ length: 100 }, () => limiter.check(keys, t0)),
    );

    // Assert
    const outcomes = results.map((r) => {
      if (r.status === 'rejected') throw r.reason;
      return r.value;
    });
    const allowed = outcomes.filter((o) => o.allowed);
    const rejected = outcomes.filter((o) => !o.allowed);
    expect(allowed).toHaveLength(20);
    expect(rejected).toHaveLength(80);
    expect([...allowed.map((o) => o.remaining)].sort((a, b) => a - b)).toEqual(
      Array.from({ length: 20 }, (_, i) => i),
    );
    for (const o of rejected) {
      expect(o.retryAfterMs).toBeGreaterThanOrEqual(1);
      expect(o.retryAfterMs).toBe(3000);
      expect(o.remaining).toBe(0);
      expect(o.index).toBe(0);
    }
    // saklanan TAT = t0 + 20·T (redler TAT'ı değiştirmedi)
    expect(Number(await redis.get(key('parallel')))).toBe(t0 + 20 * 3000);
  }, 15_000);

  it('(b) two keys are all-or-nothing: when the tenant key (burst 1) rejects, the actor key is not consumed', async () => {
    // Arrange
    const keys: RateLimitKey[] = [
      { key: key('b:actor'), policy: ACTOR },
      { key: key('b:tenant'), policy: TENANT },
    ];
    const t0 = now();
    const first = await limiter.check(keys, t0);
    expect(first).toEqual({
      allowed: true,
      index: 1,
      retryAfterMs: 0,
      remaining: 0,
      resetMs: 1000,
    });
    const actorBefore = await redis.get(key('b:actor'));
    const tenantBefore = await redis.get(key('b:tenant'));
    expect(Number(actorBefore)).toBe(t0 + 1000);

    // Act — tenant reddeder
    const second = await limiter.check(keys, t0);

    // Assert — hiçbir anahtar yazılmadı; aktör tek başına hâlâ 4 → 3 kalanı görür
    expect(second).toEqual({
      allowed: false,
      index: 1,
      retryAfterMs: 1000,
      remaining: 0,
      resetMs: 1000,
    });
    expect(await redis.get(key('b:actor'))).toBe(actorBefore);
    expect(await redis.get(key('b:tenant'))).toBe(tenantBefore);
    const actorAlone = await limiter.check([{ key: key('b:actor'), policy: ACTOR }], t0);
    expect(actorAlone).toMatchObject({ allowed: true, index: 0, remaining: 3 });
  });

  it.each([
    ['integer T (60/min, burst 5 → T 1000)', ACTOR, 700],
    // 60000/9 bölünmez → T = ceil(6666.67) = 6667; TS ve Lua aynı tam sayı aritmetiğini paylaşmalı (ADR-0006 §1)
    [
      'fractional rate (9/min, burst 3 → T 6667)',
      gcraPolicy({ rate: 9, periodMs: 60_000, burst: 3 }),
      5000,
    ],
  ] as const)(
    '(c) Lua matches the TS reference decide() on a 50-step random sequence — %s',
    async (label, policy, maxGapMs) => {
      // Arrange — aynı diziyi TS ile simüle et (izinde TAT güncellenir, redde değişmez)
      const random = lcg(20260915);
      let tat = 0;
      let t = now();
      const k = key(`c:${label.slice(0, 8)}`);
      const keys: RateLimitKey[] = [{ key: k, policy }];

      for (let i = 0; i < 50; i += 1) {
        t += Math.floor(random() * maxGapMs); // T'den kısa boşluklar burst'ü zorlar
        const expected = gcraDecide(tat, t, policy);
        if (expected.allowed) tat = expected.newTat;

        // Act
        const actual = await limiter.check(keys, t);

        // Assert
        expect(actual, `step ${i} at +${t - now()} ms`).toEqual({
          allowed: expected.allowed,
          index: 0,
          retryAfterMs: expected.retryAfterMs,
          remaining: expected.remaining,
          resetMs: expected.resetMs,
        });
      }
      expect(Number(await redis.get(k))).toBe(tat);
    },
  );

  it.each([
    // [ad, aktör politikası, tenant politikası, beklenen reddeden indeks]
    [
      'tenant key is the tighter one',
      ACTOR,
      gcraPolicy({ rate: 60, periodMs: 60_000, burst: 3 }),
      1,
    ],
    [
      'actor key is the tighter one',
      gcraPolicy({ rate: 60, periodMs: 60_000, burst: 2 }),
      ACTOR,
      0,
    ],
  ])(
    '(c′) Lua matches the in-memory adapter outcome-for-outcome on a 50-step two-key sequence — %s',
    async (name, actorPolicy, tenantPolicy, rejectingIndex) => {
      // Arrange — aynı diziyi in-memory adaptör (TS referansı, çok anahtar semantiği) ile yürüt
      const random = lcg(42);
      const memory = createMemoryRateLimiter();
      const redisKeys: RateLimitKey[] = [
        { key: key(`c2:${rejectingIndex}:actor`), policy: actorPolicy },
        { key: key(`c2:${rejectingIndex}:tenant`), policy: tenantPolicy },
      ];
      const memoryKeys: RateLimitKey[] = [
        { key: 'actor', policy: actorPolicy },
        { key: 'tenant', policy: tenantPolicy },
      ];
      let t = now();
      const trace: RateLimitOutcome[] = [];
      for (let i = 0; i < 50; i += 1) {
        t += Math.floor(random() * 900);
        // Act
        const expected = await memory.check(memoryKeys, t);
        const actual = await limiter.check(redisKeys, t);
        // Assert
        expect(actual, `${name}: step ${i}`).toEqual(expected);
        trace.push(actual);
      }
      // dizi anlamlı: izin de red de var; red hep en sıkı anahtardan
      expect(trace.some((o) => o.allowed)).toBe(true);
      expect(trace.some((o) => !o.allowed)).toBe(true);
      expect(trace.filter((o) => !o.allowed).every((o) => o.index === rejectingIndex)).toBe(true);
    },
  );

  it('(d) keys carry a PX ttl: PTTL is > 0 and ≤ resetMs, so a drained key disappears on its own', async () => {
    const keys: RateLimitKey[] = [{ key: key('d:ttl'), policy: ACTOR }];
    const t0 = now();

    const outcome = await limiter.check(keys, t0);
    const ttl = await redis.pttl(key('d:ttl'));

    expect(outcome.resetMs).toBe(1000);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(outcome.resetMs);
    // kova dolunca TTL, TAT − now kadar uzar (burst 5 → 5 s)
    for (let i = 0; i < 4; i += 1) await limiter.check(keys, t0);
    const fullTtl = await redis.pttl(key('d:ttl'));
    expect(fullTtl).toBeGreaterThan(4000);
    expect(fullTtl).toBeLessThanOrEqual(5000);
  });

  it('(e) NOSCRIPT path: after SCRIPT FLUSH the first check still works (EVAL reloads the script), the next uses EVALSHA', async () => {
    const keys: RateLimitKey[] = [{ key: key('e:noscript'), policy: ACTOR }];
    await limiter.check(keys, now());
    expect(await redis.script('EXISTS', GCRA_SHA)).toEqual([1]);

    await redis.script('FLUSH');
    expect(await redis.script('EXISTS', GCRA_SHA)).toEqual([0]);

    const afterFlush = await limiter.check(keys, now());
    expect(afterFlush).toMatchObject({ allowed: true, remaining: 3 });
    expect(await redis.script('EXISTS', GCRA_SHA)).toEqual([1]);
    expect(await limiter.check(keys, now())).toMatchObject({ allowed: true, remaining: 2 });
  });

  it('an empty key list is answered locally (no Redis call): trivially allowed', async () => {
    expect(await limiter.check([], now())).toEqual({
      allowed: true,
      index: 0,
      retryAfterMs: 0,
      remaining: 0,
      resetMs: 0,
    });
  });

  it('(f) with Redis unreachable (dead port, fail-fast client) check() rejects instead of hanging', async () => {
    const dead = fastFailClient('redis://127.0.0.1:1');
    await dead.connect().catch(() => undefined);
    try {
      const t0 = performance.now();
      await expect(
        createRedisRateLimiter(dead).check([{ key: key('f:dead'), policy: ACTOR }], now()),
      ).rejects.toBeInstanceOf(Error);
      expect(performance.now() - t0).toBeLessThan(2000);
    } finally {
      dead.disconnect();
    }
  });

  // BL-113 ailesi: ölçüm (assert yok) yalnızca `ORBIT_MEASURE=1` ile koşar
  it.skipIf(process.env['ORBIT_MEASURE'] !== '1')(
    '(g) measurement only — p50/p95/p99 of 2000 sequential checks (single key and actor+tenant)',
    async () => {
      const measure = async (n: number, fn: () => Promise<unknown>) => {
        const samples: number[] = [];
        for (let i = 0; i < n; i += 1) {
          const t0 = performance.now();
          await fn();
          samples.push(performance.now() - t0);
        }
        return {
          p50: percentile(samples, 50),
          p95: percentile(samples, 95),
          p99: percentile(samples, 99),
          max: Math.max(...samples),
        };
      };
      const wide = gcraPolicy({ rate: 600, periodMs: 60_000, burst: 5000 });
      const single = await measure(2000, () =>
        limiter.check([{ key: key('g:single'), policy: wide }], now()),
      );
      const pair = await measure(2000, () =>
        limiter.check(
          [
            { key: key('g:actor'), policy: wide },
            { key: key('g:tenant'), policy: wide },
          ],
          now(),
        ),
      );
      const fmt = (r: { p50: number; p95: number; p99: number; max: number }) =>
        `p50 ${r.p50.toFixed(3)} ms · p95 ${r.p95.toFixed(3)} ms · p99 ${r.p99.toFixed(3)} ms · max ${r.max.toFixed(3)} ms`;
      // eslint-disable-next-line no-console -- ölçüm raporu (eşik yok; kullanıcı kararı)
      console.log(
        [
          '[rate-limit perf] (Windows dev, Docker Redis; ölçüm — eşik yok)',
          `  GCRA Lua, 1 key  (2000): ${fmt(single)}`,
          `  GCRA Lua, 2 keys (2000): ${fmt(pair)}`,
        ].join('\n'),
      );
      expect(single.p99).toBeGreaterThanOrEqual(0);
      expect(pair.p99).toBeGreaterThanOrEqual(0);
    },
    60_000,
  );
});
