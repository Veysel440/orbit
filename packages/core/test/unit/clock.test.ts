import { describe, expect, it } from 'vitest';

import { FixedClock, systemClock, toIsoUtc } from '../../src/index.js';

describe('systemClock', () => {
  it('returns the current time as a fresh Date each call', () => {
    const before = Date.now();
    const a = systemClock.now();
    const b = systemClock.now();
    const after = Date.now();

    expect(a).toBeInstanceOf(Date);
    expect(a).not.toBe(b);
    expect(a.getTime()).toBeGreaterThanOrEqual(before);
    expect(b.getTime()).toBeLessThanOrEqual(after);
  });
});

describe('FixedClock', () => {
  it('defaults to a deterministic instant', () => {
    expect(new FixedClock().now().toISOString()).toBe('2026-01-01T00:00:00.000Z');
  });

  it('accepts Date, epoch ms and ISO string', () => {
    const iso = '2026-09-13T10:00:00.000Z';
    expect(new FixedClock(new Date(iso)).now().toISOString()).toBe(iso);
    expect(new FixedClock(Date.parse(iso)).now().toISOString()).toBe(iso);
    expect(new FixedClock(iso).now().toISOString()).toBe(iso);
  });

  it('rejects invalid dates', () => {
    expect(() => new FixedClock('not a date')).toThrow(TypeError);
  });

  it('returns a new Date instance that callers cannot mutate into the clock', () => {
    const clock = new FixedClock('2026-01-01T00:00:00.000Z');
    const value = clock.now();
    value.setUTCFullYear(1999);

    expect(clock.now().toISOString()).toBe('2026-01-01T00:00:00.000Z');
  });

  it('advances and rewinds', () => {
    const clock = new FixedClock('2026-01-01T00:00:00.000Z');
    clock.advance(90_000);
    expect(clock.now().toISOString()).toBe('2026-01-01T00:01:30.000Z');
    clock.advance(-30_000);
    expect(clock.now().toISOString()).toBe('2026-01-01T00:01:00.000Z');
    clock.set('2030-06-15T12:00:00.000Z');
    expect(clock.now().toISOString()).toBe('2030-06-15T12:00:00.000Z');
  });
});

describe('toIsoUtc', () => {
  it('formats as ISO-8601 with Z suffix', () => {
    expect(toIsoUtc(new Date(Date.UTC(2026, 8, 13, 1, 2, 3, 4)))).toBe('2026-09-13T01:02:03.004Z');
  });
});
