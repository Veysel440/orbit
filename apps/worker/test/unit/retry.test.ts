import { describe, expect, it } from 'vitest';

import { createRetryPolicy, exponentialBackoff, noBackoff } from '../../src/events/retry.js';

describe('exponentialBackoff', () => {
  it('grows by factor and caps at maxMs (no jitter)', () => {
    const backoff = exponentialBackoff({ baseMs: 100, factor: 4, maxMs: 5000, jitter: 0 });
    expect([1, 2, 3, 4, 5].map(backoff)).toEqual([100, 400, 1600, 5000, 5000]);
  });

  it('applies bounded jitter', () => {
    const low = exponentialBackoff({ baseMs: 1000, jitter: 0.2, random: () => 0 });
    const high = exponentialBackoff({ baseMs: 1000, jitter: 0.2, random: () => 1 });
    const mid = exponentialBackoff({ baseMs: 1000, jitter: 0.2, random: () => 0.5 });
    expect(low(1)).toBe(800);
    expect(high(1)).toBe(1200);
    expect(mid(1)).toBe(1000);
  });

  it('rejects invalid attempts and jitter', () => {
    const backoff = exponentialBackoff();
    expect(() => backoff(0)).toThrow(RangeError);
    expect(() => backoff(1.5)).toThrow(RangeError);
    expect(() => exponentialBackoff({ jitter: 2 })).toThrow(RangeError);
  });
});

describe('createRetryPolicy', () => {
  it('defaults to 5 attempts with exponential backoff', () => {
    const policy = createRetryPolicy();
    expect(policy.maxAttempts).toBe(5);
    expect(policy.backoffMs(1)).toBeGreaterThan(0);
  });

  it('accepts a custom backoff (noBackoff for tests)', () => {
    const policy = createRetryPolicy(3, noBackoff);
    expect(policy.maxAttempts).toBe(3);
    expect(policy.backoffMs(2)).toBe(0);
  });

  it('rejects non-positive attempts', () => {
    expect(() => createRetryPolicy(0)).toThrow(RangeError);
    expect(() => createRetryPolicy(2.5)).toThrow(RangeError);
  });
});
