import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import {
  decide,
  emissionIntervalMs,
  gcraPolicy,
  toleranceMs,
  type GcraDecision,
  type GcraPolicy,
} from '../../../src/algo/gcra.js';

/** 2026-09-15T10:00:00Z — sabit taban; varış zamanları bunun üzerine ofsetlenir (Clock sabit, gerçek saat yok). */
const BASE_MS = Date.UTC(2026, 8, 15, 10, 0, 0);

/** ADR-0006 "Doğrulama": T tam sayı üretilir (periodMs = T · rate) ki ms aritmetiği kesin olsun. */
interface PolicyCase {
  T: number;
  policy: GcraPolicy;
}

const policyArb: fc.Arbitrary<PolicyCase> = fc
  .record({
    T: fc.integer({ min: 1, max: 1000 }),
    rate: fc.integer({ min: 1, max: 100 }),
    burst: fc.integer({ min: 1, max: 50 }),
  })
  .map(({ T, rate, burst }) => ({ T, policy: gcraPolicy({ rate, periodMs: T * rate, burst }) }));

const nowArb = fc.integer({ min: 0, max: 2_000_000_000 }).map((offset) => BASE_MS + offset);

/** Sıralı (azalmayan) varış zamanları: taban + kümülatif boşluklar. */
const arrivalsArb = fc
  .tuple(nowArb, fc.array(fc.integer({ min: 0, max: 3000 }), { minLength: 1, maxLength: 100 }))
  .map(([start, gaps]) => {
    const arrivals: number[] = [];
    let t = start;
    for (const gap of gaps) {
      t += gap;
      arrivals.push(t);
    }
    return arrivals;
  });

interface Step {
  now: number;
  before: number;
  decision: GcraDecision;
}

/** Tek anahtar simülasyonu: izinde TAT güncellenir, redde değişmez (adaptörlerin yaptığı gibi). */
function simulate(policy: GcraPolicy, arrivals: readonly number[]): Step[] {
  let tat = 0;
  const steps: Step[] = [];
  for (const now of arrivals) {
    const decision = decide(tat, now, policy);
    steps.push({ now, before: tat, decision });
    if (decision.allowed) tat = decision.newTat;
  }
  return steps;
}

describe('gcraPolicy', () => {
  it('returns the validated policy unchanged for a sane input', () => {
    // Arrange
    const input = { rate: 600, periodMs: 60_000, burst: 100 };
    // Act
    const policy = gcraPolicy(input);
    // Assert
    expect(policy).toEqual({ rate: 600, periodMs: 60_000, burst: 100 });
  });

  it.each([
    ['rate 0', { rate: 0, periodMs: 60_000, burst: 1 }],
    ['rate negative', { rate: -5, periodMs: 60_000, burst: 1 }],
    ['rate NaN', { rate: Number.NaN, periodMs: 60_000, burst: 1 }],
    ['rate Infinity', { rate: Number.POSITIVE_INFINITY, periodMs: 60_000, burst: 1 }],
    ['periodMs 0', { rate: 1, periodMs: 0, burst: 1 }],
    ['periodMs negative', { rate: 1, periodMs: -1, burst: 1 }],
    ['periodMs NaN', { rate: 1, periodMs: Number.NaN, burst: 1 }],
    ['burst 0', { rate: 1, periodMs: 1000, burst: 0 }],
    ['burst 1.5 (non-integer)', { rate: 1, periodMs: 1000, burst: 1.5 }],
    ['burst NaN', { rate: 1, periodMs: 1000, burst: Number.NaN }],
    ['burst negative', { rate: 1, periodMs: 1000, burst: -1 }],
  ])('rejects %s with a RangeError (configuration error, not AppError)', (_, input) => {
    expect(() => gcraPolicy(input)).toThrow(RangeError);
  });
});

describe('emissionIntervalMs / toleranceMs', () => {
  it('T = periodMs / rate and τ = (burst − 1) · T for the default read policy (600/min, burst 100)', () => {
    const policy = gcraPolicy({ rate: 600, periodMs: 60_000, burst: 100 });
    expect(emissionIntervalMs(policy)).toBe(100);
    expect(toleranceMs(policy)).toBe(9_900);
  });

  it('burst 1 means zero tolerance (strict rate, no burst)', () => {
    const policy = gcraPolicy({ rate: 5, periodMs: 60_000, burst: 1 });
    expect(emissionIntervalMs(policy)).toBe(12_000);
    expect(toleranceMs(policy)).toBe(0);
  });

  it('T is rounded UP to whole ms when rate does not divide the period (integer arithmetic, ADR-0006 §1)', () => {
    expect(emissionIntervalMs(gcraPolicy({ rate: 9, periodMs: 60_000, burst: 3 }))).toBe(6_667);
    expect(toleranceMs(gcraPolicy({ rate: 9, periodMs: 60_000, burst: 3 }))).toBe(13_334);
    expect(emissionIntervalMs(gcraPolicy({ rate: 7, periodMs: 60_000, burst: 1 }))).toBe(8_572);
    // hız pencereyi aşsa bile T ≥ 1 ms (0 → sonsuz izin olurdu)
    expect(emissionIntervalMs(gcraPolicy({ rate: 5_000_000, periodMs: 60_000, burst: 1 }))).toBe(1);
  });
});

describe('decide — unknown / stale TAT means an empty bucket', () => {
  const policy = gcraPolicy({ rate: 60, periodMs: 60_000, burst: 3 });
  const now = BASE_MS;
  const fresh = decide(0, now, policy);

  it('a fresh bucket allows and sets tat = now + T with remaining = burst − 1', () => {
    expect(fresh).toEqual({
      allowed: true,
      newTat: now + 1000,
      retryAfterMs: 0,
      remaining: 2,
      resetMs: 1000,
    });
  });

  it.each([
    ['NaN', Number.NaN],
    ['negative', -1],
    ['-Infinity', Number.NEGATIVE_INFINITY],
    ['a TAT in the past (tat < now)', now - 1],
    ['a TAT exactly at now', now],
  ])('%s is treated like tat = 0 (identical decision)', (_, tat) => {
    expect(decide(tat, now, policy)).toEqual(fresh);
  });
});

describe('decide — same-instant burst', () => {
  it('exactly `burst` requests pass at one instant; the next is rejected with retryAfterMs = T and an unchanged TAT', () => {
    fc.assert(
      fc.property(policyArb, nowArb, ({ T, policy }, now) => {
        // Arrange / Act — burst + 3 istek aynı anda
        const steps = simulate(
          policy,
          Array.from({ length: policy.burst + 3 }, () => now),
        );
        // Assert
        const allowed = steps.filter((s) => s.decision.allowed);
        expect(allowed).toHaveLength(policy.burst);
        expect(steps.slice(0, policy.burst).every((s) => s.decision.allowed)).toBe(true);
        for (const rejected of steps.slice(policy.burst)) {
          expect(rejected.decision.allowed).toBe(false);
          expect(rejected.decision.retryAfterMs).toBe(T);
          expect(rejected.decision.newTat).toBe(now + policy.burst * T);
          expect(rejected.decision.remaining).toBe(0);
          expect(rejected.decision.resetMs).toBe(policy.burst * T);
        }
      }),
      { numRuns: 100 },
    );
  });

  it('remaining counts down by one per same-instant allow: burst − 1, …, 0', () => {
    fc.assert(
      fc.property(policyArb, nowArb, ({ policy }, now) => {
        const steps = simulate(
          policy,
          Array.from({ length: policy.burst }, () => now),
        );
        expect(steps.map((s) => s.decision.remaining)).toEqual(
          Array.from({ length: policy.burst }, (_, k) => policy.burst - 1 - k),
        );
      }),
      { numRuns: 100 },
    );
  });

  it('fractional T (rate 9/min, burst 3): still exactly `burst` requests pass at one instant', () => {
    // Arrange — 60000 / 9 = 6666.666… ms → T yukarı yuvarlanır (6667); kayan nokta hatası yok (ADR-0006 §1)
    const policy = gcraPolicy({ rate: 9, periodMs: 60_000, burst: 3 });
    // Act
    const steps = simulate(policy, [BASE_MS, BASE_MS, BASE_MS, BASE_MS]);
    // Assert
    expect(steps.map((s) => s.decision.allowed)).toEqual([true, true, true, false]);
  });
});

describe('decide — sliding window bound (property)', () => {
  it('in every closed window [t_i, t_j] of a sorted arrival sequence, allowed ≤ burst + floor((t_j − t_i) / T)', () => {
    fc.assert(
      fc.property(policyArb, arrivalsArb, ({ T, policy }, arrivals) => {
        const steps = simulate(policy, arrivals);
        const prefix = [0];
        for (const s of steps)
          prefix.push(prefix[prefix.length - 1]! + (s.decision.allowed ? 1 : 0));
        for (let i = 0; i < arrivals.length; i += 1) {
          for (let j = i; j < arrivals.length; j += 1) {
            const allowedInWindow = prefix[j + 1]! - prefix[i]!;
            const bound = policy.burst + Math.floor((arrivals[j]! - arrivals[i]!) / T);
            if (allowedInWindow > bound) {
              throw new Error(
                `window [${i}, ${j}] Δ=${arrivals[j]! - arrivals[i]!} allowed ${allowedInWindow} > ${bound}`,
              );
            }
          }
        }
      }),
      { numRuns: 100 },
    );
  });

  it('requests spaced ≥ T apart are always allowed and always see a full bucket (remaining = burst − 1)', () => {
    fc.assert(
      fc.property(
        policyArb,
        nowArb,
        fc.array(fc.integer({ min: 0, max: 5000 }), { minLength: 1, maxLength: 100 }),
        ({ T, policy }, start, extras) => {
          const arrivals: number[] = [];
          let t = start;
          for (const extra of extras) {
            arrivals.push(t);
            t += T + extra;
          }
          const steps = simulate(policy, arrivals);
          expect(steps.every((s) => s.decision.allowed)).toBe(true);
          expect(steps.every((s) => s.decision.remaining === policy.burst - 1)).toBe(true);
          expect(steps.every((s) => s.decision.newTat === s.now + T)).toBe(true);
        },
      ),
      { numRuns: 100 },
    );
  });
});

describe('decide — retryAfterMs is exact and TAT is monotone (property)', () => {
  it('after a rejection at `now`, the same TAT allows at now + retryAfterMs and still rejects at now + retryAfterMs − 1', () => {
    fc.assert(
      fc.property(policyArb, arrivalsArb, ({ policy }, arrivals) => {
        const rejected = simulate(policy, arrivals).filter((s) => !s.decision.allowed);
        for (const { now, before, decision } of rejected) {
          expect(decision.retryAfterMs).toBeGreaterThanOrEqual(1);
          expect(Number.isInteger(decision.retryAfterMs)).toBe(true);
          expect(decide(before, now + decision.retryAfterMs, policy).allowed).toBe(true);
          expect(decide(before, now + decision.retryAfterMs - 1, policy).allowed).toBe(false);
        }
      }),
      { numRuns: 100 },
    );
  });

  it('an allow never lowers the TAT (tat ≥ previous, tat ≥ now + T); a reject leaves it untouched', () => {
    fc.assert(
      fc.property(policyArb, arrivalsArb, ({ T, policy }, arrivals) => {
        for (const { now, before, decision } of simulate(policy, arrivals)) {
          if (decision.allowed) {
            expect(decision.newTat).toBeGreaterThanOrEqual(before);
            expect(decision.newTat).toBeGreaterThanOrEqual(now + T);
            expect(decision.retryAfterMs).toBe(0);
            expect(decision.resetMs).toBe(decision.newTat - now);
          } else {
            expect(decision.newTat).toBe(before);
            expect(decision.remaining).toBe(0);
            expect(decision.resetMs).toBe(before - now);
            expect(decision.resetMs).toBeGreaterThanOrEqual(decision.retryAfterMs);
          }
        }
      }),
      { numRuns: 100 },
    );
  });
});

describe('decide — remaining refills one slot per T', () => {
  // burst 3, T = 1000 ms; kova t0'da tamamen dolduruluyor
  const policy = gcraPolicy({ rate: 60, periodMs: 60_000, burst: 3 });
  const t0 = BASE_MS;
  const full = simulate(policy, [t0, t0, t0]);
  const tat = full[full.length - 1]!.decision.newTat;

  it('the bucket is full after `burst` allows: remaining 0, TAT = t0 + burst · T', () => {
    expect(full.map((s) => s.decision.remaining)).toEqual([2, 1, 0]);
    expect(tat).toBe(t0 + 3000);
  });

  it.each([
    ['1 ms before T has elapsed → rejected, retryAfterMs 1', 999, false, 0, 1],
    ['exactly T later → one slot back (allowed, remaining 0)', 1000, true, 0, 0],
    ['exactly 2T later → two slots back (allowed, remaining 1)', 2000, true, 1, 0],
    ['exactly 3T later → bucket empty again (allowed, remaining 2)', 3000, true, 2, 0],
    ['long after → still remaining = burst − 1 (no over-refill)', 60_000, true, 2, 0],
  ])('%s', (_, offsetMs, allowed, remaining, retryAfterMs) => {
    const decision = decide(tat, t0 + offsetMs, policy);
    expect(decision.allowed).toBe(allowed);
    expect(decision.remaining).toBe(remaining);
    expect(decision.retryAfterMs).toBe(retryAfterMs);
  });
});
