import { isErr, isOk, unwrap } from '@orbit/core';
import { describe, expect, it } from 'vitest';

import {
  DEFAULT_RATE_LIMIT_POLICY,
  RATE_LIMIT_WINDOW_MS,
  compilePolicy,
  parseGroupLimit,
  scalePolicy,
  toGcra,
  type RateLimitPolicy,
} from '../../src/rate-limit/policy.js';

describe('parseGroupLimit — env spec "<per-minute>:<burst>"', () => {
  it.each([
    ['600:100', { perMinute: 600, burst: 100 }],
    [' 5:5 ', { perMinute: 5, burst: 5 }],
    ['1:1', { perMinute: 1, burst: 1 }],
    ['9999999:9999999', { perMinute: 9_999_999, burst: 9_999_999 }],
  ])('parses %j', (text, expected) => {
    const parsed = parseGroupLimit(text);
    expect(isOk(parsed)).toBe(true);
    expect(unwrap(parsed)).toEqual(expected);
  });

  it.each([
    ['missing burst', '600'],
    ['per-minute 0', '0:1'],
    ['burst 0', '1:0'],
    ['non-numeric', 'a:b'],
    ['three parts', '600:100:1'],
    ['empty', ''],
    ['negative', '-1:5'],
    ['decimal', '1.5:5'],
    ['eight digits (regex cap)', '10000000:1'],
    ['spaces inside', '600 :100'],
  ])('rejects %s (%j) with an err naming the input (no throw)', (_, text) => {
    const parsed = parseGroupLimit(text);
    expect(isErr(parsed)).toBe(true);
    if (isErr(parsed)) {
      expect(parsed.error).toMatch(text.trim() === '' ? /rate limit/ : text.trim());
    }
  });
});

describe('toGcra', () => {
  it('maps per-minute to a 60 000 ms period GCRA policy', () => {
    expect(toGcra({ perMinute: 600, burst: 100 })).toEqual({
      rate: 600,
      periodMs: 60_000,
      burst: 100,
    });
  });

  it('propagates gcraPolicy validation (burst 0 → RangeError)', () => {
    expect(() => toGcra({ perMinute: 600, burst: 0 })).toThrow(RangeError);
  });
});

describe('DEFAULT_RATE_LIMIT_POLICY (ADR-0006 §3)', () => {
  it('matches the decided table: auth 5/5 · read 600/100 · write 120/30 · admin 60/20 · tenant 3000/500', () => {
    expect(DEFAULT_RATE_LIMIT_POLICY).toEqual({
      auth: { perMinute: 5, burst: 5 },
      read: { perMinute: 600, burst: 100 },
      write: { perMinute: 120, burst: 30 },
      admin: { perMinute: 60, burst: 20 },
      tenant: { perMinute: 3000, burst: 500 },
    });
  });

  it('compilePolicy pairs every slot with its GCRA parameters once (boot-time validation)', () => {
    const compiled = compilePolicy(DEFAULT_RATE_LIMIT_POLICY);
    expect(compiled.admin).toEqual({
      limit: { perMinute: 60, burst: 20 },
      gcra: { rate: 60, periodMs: RATE_LIMIT_WINDOW_MS, burst: 20 },
    });
    expect(compiled.tenant.gcra.rate).toBe(3000);
    expect(RATE_LIMIT_WINDOW_MS).toBe(60_000);
    expect(() =>
      compilePolicy({ ...DEFAULT_RATE_LIMIT_POLICY, read: { perMinute: 600, burst: 0 } }),
    ).toThrow(RangeError);
  });
});

describe('scalePolicy — fallback (instance-local) policy', () => {
  it('×0.5 rounds up on every group and the tenant total', () => {
    expect(scalePolicy(DEFAULT_RATE_LIMIT_POLICY, 0.5)).toEqual({
      auth: { perMinute: 3, burst: 3 },
      read: { perMinute: 300, burst: 50 },
      write: { perMinute: 60, burst: 15 },
      admin: { perMinute: 30, burst: 10 },
      tenant: { perMinute: 1500, burst: 250 },
    });
  });

  it('never drops below 1 (factor 0 and 1:1 limits stay valid GCRA input)', () => {
    const ones: RateLimitPolicy = {
      auth: { perMinute: 1, burst: 1 },
      read: { perMinute: 1, burst: 1 },
      write: { perMinute: 1, burst: 1 },
      admin: { perMinute: 1, burst: 1 },
      tenant: { perMinute: 1, burst: 1 },
    };
    expect(scalePolicy(ones, 0.5)).toEqual(ones);
    expect(scalePolicy(DEFAULT_RATE_LIMIT_POLICY, 0)).toEqual(ones);
    for (const limit of Object.values(scalePolicy(DEFAULT_RATE_LIMIT_POLICY, 0))) {
      expect(() => toGcra(limit)).not.toThrow();
      expect(toGcra(limit).burst).toBe(1);
    }
  });

  it('does not mutate the input policy', () => {
    const before = structuredClone(DEFAULT_RATE_LIMIT_POLICY);
    scalePolicy(DEFAULT_RATE_LIMIT_POLICY, 0.5);
    expect(DEFAULT_RATE_LIMIT_POLICY).toEqual(before);
  });
});
