import { beforeEach, describe, expect, it } from 'vitest';

import { _resetUuidv7State, isUuid, isUuidV7, uuidv7, uuidv7Timestamp } from '../../src/ids.js';

const V7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('uuidv7', () => {
  beforeEach(() => _resetUuidv7State());

  it('produces RFC 9562 formatted v7 ids (version nibble 7, variant 10xx)', () => {
    for (let i = 0; i < 200; i += 1) {
      expect(uuidv7()).toMatch(V7_RE);
    }
  });

  it('embeds the millisecond timestamp in the first 48 bits', () => {
    const at = Date.UTC(2026, 8, 13, 12, 34, 56, 789);
    const id = uuidv7(at);

    expect(uuidv7Timestamp(id)).toBe(at);
  });

  it('is unique and strictly increasing within the same millisecond', () => {
    const at = Date.UTC(2026, 0, 1);
    const ids = Array.from({ length: 1000 }, () => uuidv7(at));

    expect(new Set(ids).size).toBe(ids.length);
    for (let i = 1; i < ids.length; i += 1) {
      expect(ids[i]! > ids[i - 1]!).toBe(true);
    }
  });

  it('sorts lexicographically by time across milliseconds', () => {
    const base = Date.UTC(2026, 0, 1);
    const earlier = uuidv7(base);
    const later = uuidv7(base + 1);
    const muchLater = uuidv7(base + 24 * 60 * 60 * 1000);

    expect([later, muchLater, earlier].sort()).toEqual([earlier, later, muchLater]);
  });

  it('stays monotonic when the clock goes backwards', () => {
    const base = Date.UTC(2026, 0, 1, 0, 0, 10);
    const first = uuidv7(base);
    const second = uuidv7(base - 5000); // NTP geri düzeltmesi

    expect(second > first).toBe(true);
    expect(uuidv7Timestamp(second)).toBe(base);
  });

  it('rolls over to the next millisecond when the 12-bit counter overflows', () => {
    const at = Date.UTC(2026, 0, 1);
    const ids = Array.from({ length: 5000 }, () => uuidv7(at));

    expect(new Set(ids).size).toBe(ids.length);
    const timestamps = new Set(ids.map((id) => uuidv7Timestamp(id) ?? -1));
    expect(timestamps.size).toBeGreaterThan(1);
    expect(Math.min(...timestamps)).toBe(at);
    expect(ids).toEqual([...ids].sort());
  });
});

describe('isUuid / isUuidV7 / uuidv7Timestamp', () => {
  it('accepts v7 ids and generic uuids', () => {
    const id = uuidv7();
    expect(isUuid(id)).toBe(true);
    expect(isUuidV7(id)).toBe(true);
    expect(isUuid('123e4567-e89b-42d3-a456-426614174000')).toBe(true); // v4
    expect(isUuidV7('123e4567-e89b-42d3-a456-426614174000')).toBe(false);
  });

  it('rejects garbage', () => {
    expect(isUuid('')).toBe(false);
    expect(isUuid('not-a-uuid')).toBe(false);
    expect(isUuid(123)).toBe(false);
    expect(isUuid(undefined)).toBe(false);
    expect(uuidv7Timestamp('not-a-uuid')).toBeNull();
  });
});
