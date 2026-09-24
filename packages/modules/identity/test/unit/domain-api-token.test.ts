import { ValidationError } from '@orbit/core';
import { API_TOKEN_MAX_TTL_MS } from '@orbit/contracts';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import {
  API_TOKEN_LIMIT_PER_USER,
  assertTokenCapacity,
  assertTokenExpiry,
  assertTokenHolderActive,
} from '../../src/domain/api-token.js';

// BL-46: createApiToken'dan domain'e taşınan saf kurallar (expiry penceresi, kullanıcı başına sınır, aktif üye).
const NOW = new Date('2026-09-15T10:00:00.000Z');
const at = (offsetMs: number) => new Date(NOW.getTime() + offsetMs);

/** Fırlatılan hatayı döndürür (fırlatmazsa `undefined`) — tip + `code` + issue path ile assert için. */
function caught(fn: () => void): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return undefined;
}

const issuePaths = (error: unknown) =>
  error instanceof ValidationError ? error.issues.map((issue) => issue.path) : null;

describe('API token limit constant', () => {
  it('is 50 active tokens per user', () => {
    expect(API_TOKEN_LIMIT_PER_USER).toBe(50);
  });
});

describe('assertTokenExpiry', () => {
  it.each([
    ['null (no expiry)', null],
    ['now + 1 ms', at(1)],
    ['exactly now + 2 years (API_TOKEN_MAX_TTL_MS)', at(API_TOKEN_MAX_TTL_MS)],
  ])('accepts %s', (_, expiresAt) => {
    // Act
    const error = caught(() => assertTokenExpiry(expiresAt, NOW));
    // Assert
    expect(error).toBeUndefined();
  });

  it.each([
    ['exactly now', at(0)],
    ['now - 1 ms', at(-1)],
    ['far in the past', new Date('2020-01-01T00:00:00.000Z')],
    ['now + 2 years + 1 ms', at(API_TOKEN_MAX_TTL_MS + 1)],
  ])('rejects %s with a ValidationError on expiresAt', (_, expiresAt) => {
    // Act
    const error = caught(() => assertTokenExpiry(expiresAt, NOW));
    // Assert
    expect(error).toBeInstanceOf(ValidationError);
    expect((error as ValidationError).code).toBe('VALIDATION');
    expect(issuePaths(error)).toEqual(['expiresAt']);
  });

  it('property: accepted iff 0 < expiresAt - now <= 2 years', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: -API_TOKEN_MAX_TTL_MS, max: 2 * API_TOKEN_MAX_TTL_MS }),
        (offsetMs) => {
          const error = caught(() => assertTokenExpiry(at(offsetMs), NOW));
          const expectedOk = offsetMs > 0 && offsetMs <= API_TOKEN_MAX_TTL_MS;
          expect(error === undefined).toBe(expectedOk);
          if (!expectedOk) expect(issuePaths(error)).toEqual(['expiresAt']);
        },
      ),
      { numRuns: 100 },
    );
  });
});

describe('assertTokenCapacity', () => {
  it.each([0, 1, 49])('accepts %i active tokens (room for one more)', (activeCount) => {
    // Act
    const error = caught(() => assertTokenCapacity(activeCount));
    // Assert
    expect(error).toBeUndefined();
  });

  it.each([50, 51, 1000])(
    'rejects %i active tokens with a ValidationError on name',
    (activeCount) => {
      // Act
      const error = caught(() => assertTokenCapacity(activeCount));
      // Assert
      expect(error).toBeInstanceOf(ValidationError);
      expect(issuePaths(error)).toEqual(['name']);
    },
  );
});

describe('assertTokenHolderActive', () => {
  it('accepts an active member', () => {
    // Act
    const error = caught(() => assertTokenHolderActive('active'));
    // Assert
    expect(error).toBeUndefined();
  });

  it.each(['invited', 'suspended'] as const)(
    'rejects a %s member with a ValidationError on userId',
    (status) => {
      // Act
      const error = caught(() => assertTokenHolderActive(status));
      // Assert
      expect(error).toBeInstanceOf(ValidationError);
      expect(issuePaths(error)).toEqual(['userId']);
    },
  );
});
