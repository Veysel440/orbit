import { FixedClock, gcraPolicy } from '@orbit/core';
import { describe, expect, it } from 'vitest';

import { createMemoryRateLimiter } from '../../src/rate-limit/memory-rate-limiter.js';

/** T = 1000 ms; burst 3 → τ = 2000 ms. */
const ACTOR = gcraPolicy({ rate: 60, periodMs: 60_000, burst: 3 });
/** T = 1000 ms; burst 1 → τ = 0 (katı hız). */
const TENANT = gcraPolicy({ rate: 60, periodMs: 60_000, burst: 1 });

const clock = new FixedClock('2026-09-15T10:00:00.000Z');
const now = () => clock.now().getTime();

describe('createMemoryRateLimiter — single key', () => {
  it('a fresh key is allowed with remaining = burst − 1 and resetMs = T; the entry is stored', async () => {
    // Arrange
    const limiter = createMemoryRateLimiter();
    // Act
    const outcome = await limiter.check([{ key: 'a', policy: ACTOR }], now());
    // Assert
    expect(outcome).toEqual({
      allowed: true,
      index: 0,
      retryAfterMs: 0,
      remaining: 2,
      resetMs: 1000,
    });
    expect(limiter.size()).toBe(1);
  });

  it('the (burst + 1)-th same-instant check is rejected with retryAfterMs = T and remaining 0', async () => {
    const limiter = createMemoryRateLimiter();
    const keys = [{ key: 'a', policy: ACTOR }];
    for (let i = 0; i < 3; i += 1) expect((await limiter.check(keys, now())).allowed).toBe(true);

    const rejected = await limiter.check(keys, now());

    expect(rejected).toEqual({
      allowed: false,
      index: 0,
      retryAfterMs: 1000,
      remaining: 0,
      resetMs: 3000,
    });
  });

  it('an empty key list is trivially allowed and stores nothing', async () => {
    const limiter = createMemoryRateLimiter();
    expect(await limiter.check([], now())).toEqual({
      allowed: true,
      index: 0,
      retryAfterMs: 0,
      remaining: 0,
      resetMs: 0,
    });
    expect(limiter.size()).toBe(0);
  });
});

describe('createMemoryRateLimiter — several keys are all-or-nothing', () => {
  it('when the second key rejects, the first key is not consumed and index points at the rejecting key', async () => {
    // Arrange — tenant anahtarı (burst 1) ilk çağrıda dolar
    const limiter = createMemoryRateLimiter();
    const keys = [
      { key: 'actor', policy: ACTOR },
      { key: 'tenant', policy: TENANT },
    ];
    const first = await limiter.check(keys, now());
    expect(first).toEqual({
      allowed: true,
      index: 1,
      retryAfterMs: 0,
      remaining: 0,
      resetMs: 1000,
    });

    // Act — ikinci çağrı: aktör izin verirdi, tenant reddeder
    const second = await limiter.check(keys, now());

    // Assert — red tenant'tan; aktör tüketilmedi: tek başına hâlâ 2 → 1 kalanı var
    expect(second).toEqual({
      allowed: false,
      index: 1,
      retryAfterMs: 1000,
      remaining: 0,
      resetMs: 1000,
    });
    const actorAlone = await limiter.check([{ key: 'actor', policy: ACTOR }], now());
    expect(actorAlone).toMatchObject({ allowed: true, remaining: 1 });
  });

  it('when all keys allow, every key is consumed and the outcome reflects the tightest one', async () => {
    const limiter = createMemoryRateLimiter();
    const keys = [
      { key: 'actor', policy: ACTOR },
      { key: 'tenant', policy: gcraPolicy({ rate: 60, periodMs: 60_000, burst: 2 }) },
    ];

    const outcome = await limiter.check(keys, now());

    expect(outcome).toEqual({
      allowed: true,
      index: 1,
      retryAfterMs: 0,
      remaining: 1,
      resetMs: 1000,
    });
    expect(limiter.size()).toBe(2);
    expect(await limiter.check([{ key: 'actor', policy: ACTOR }], now())).toMatchObject({
      remaining: 1,
    });
    expect(await limiter.check([{ key: 'tenant', policy: keys[1]!.policy }], now())).toMatchObject({
      remaining: 0,
    });
  });

  it('with equal remaining the first key wins the index (stable tie-break)', async () => {
    const limiter = createMemoryRateLimiter();
    const outcome = await limiter.check(
      [
        { key: 'x', policy: ACTOR },
        { key: 'y', policy: ACTOR },
      ],
      now(),
    );
    expect(outcome.index).toBe(0);
  });
});

describe('createMemoryRateLimiter — memory bounds', () => {
  it('maxEntries evicts the oldest inserted key; the evicted key starts over with a full bucket', async () => {
    // Arrange
    const limiter = createMemoryRateLimiter({ maxEntries: 2 });
    await limiter.check([{ key: 'a', policy: ACTOR }], now());
    await limiter.check([{ key: 'b', policy: ACTOR }], now());
    // Act — üçüncü anahtar: en eski (a) düşer
    await limiter.check([{ key: 'c', policy: ACTOR }], now());
    // Assert
    expect(limiter.size()).toBe(2);
    expect(await limiter.check([{ key: 'b', policy: ACTOR }], now())).toMatchObject({
      remaining: 1,
    });
    expect(await limiter.check([{ key: 'a', policy: ACTOR }], now())).toMatchObject({
      remaining: 2,
    });
  });

  it('re-checking a key refreshes its position, so the least recently used key is the one evicted', async () => {
    const limiter = createMemoryRateLimiter({ maxEntries: 2 });
    await limiter.check([{ key: 'a', policy: ACTOR }], now());
    await limiter.check([{ key: 'b', policy: ACTOR }], now());
    await limiter.check([{ key: 'a', policy: ACTOR }], now()); // a yenilendi → b en eski

    await limiter.check([{ key: 'c', policy: ACTOR }], now());

    expect(limiter.size()).toBe(2);
    expect(await limiter.check([{ key: 'a', policy: ACTOR }], now())).toMatchObject({
      remaining: 0,
    });
    expect(await limiter.check([{ key: 'b', policy: ACTOR }], now())).toMatchObject({
      remaining: 2,
    });
  });

  it('an expired TAT (tat ≤ now) is purged on read even when the overall check is rejected', async () => {
    // Arrange — a: t0'da 1 istek → tat = t0 + 1000; b: t0 + 500'de dolar → tat = t0 + 1500
    const limiter = createMemoryRateLimiter();
    const t0 = now();
    await limiter.check([{ key: 'a', policy: ACTOR }], t0);
    await limiter.check([{ key: 'b', policy: TENANT }], t0 + 500);
    expect(limiter.size()).toBe(2);

    // Act — t0 + 1000: a süresi geçmiş (okunurken silinir), b reddeder → hiçbir şey yazılmaz
    const outcome = await limiter.check(
      [
        { key: 'a', policy: ACTOR },
        { key: 'b', policy: TENANT },
      ],
      t0 + 1000,
    );

    // Assert
    expect(outcome).toMatchObject({ allowed: false, index: 1, retryAfterMs: 500 });
    expect(limiter.size()).toBe(1);
    expect(await limiter.check([{ key: 'a', policy: ACTOR }], t0 + 1000)).toMatchObject({
      allowed: true,
      remaining: 2,
    });
  });

  it('re-checking the same key after its TAT elapsed keeps a single entry (no duplicate growth)', async () => {
    const limiter = createMemoryRateLimiter();
    const t0 = now();
    for (let i = 0; i < 5; i += 1) {
      await limiter.check([{ key: 'a', policy: ACTOR }], t0 + i * 10_000);
    }
    expect(limiter.size()).toBe(1);
  });
});
