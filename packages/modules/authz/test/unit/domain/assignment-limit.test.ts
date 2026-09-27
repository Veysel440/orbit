import { ValidationError } from '@orbit/core';
import { describe, expect, it } from 'vitest';

import { assertAssignmentLimit } from '../../../src/domain/scheme.js';
import { MAX_PROJECT_SCHEME_ASSIGNMENTS_PER_TENANT } from '../../../src/index.js';

/**
 * A6b · BG-30 (K5 → a): proje şema ataması tavanı — tenant başına 1 000 satır (roller/şemalar kalıbı:
 * `assertRoleLimit`, `assertSchemeLimit`). `currentCount >= 1000` → `ValidationError` (422), issue
 * `{ path: 'projectId', code: 'limit' }`. Mesaj metni sözleşme dışı.
 */
function rejection(run: () => void): ValidationError {
  try {
    run();
  } catch (error) {
    if (error instanceof ValidationError) return error;
    throw error;
  }
  throw new Error('ValidationError bekleniyordu; tavan aşımı kabul edildi');
}

describe('project scheme assignment limit (BG-30 · K5)', () => {
  it('MAX_PROJECT_SCHEME_ASSIGNMENTS_PER_TENANT is exported from the package root and equals 1 000', () => {
    expect(MAX_PROJECT_SCHEME_ASSIGNMENTS_PER_TENANT).toBe(1000);
  });

  it.each([0, 1, 998, 999])('%i existing assignments leave room for a new one', (count) => {
    // Act
    const result = assertAssignmentLimit(count);

    // Assert
    expect(result).toBeUndefined();
  });

  it.each([1000, 1001, 5000])(
    '%i existing assignments reject a new one with ValidationError (422, path projectId, code limit)',
    (count) => {
      // Act
      const error = rejection(() => assertAssignmentLimit(count));

      // Assert
      expect(error.httpStatus).toBe(422);
      expect(error.issues).toEqual([
        { path: 'projectId', code: 'limit', message: expect.any(String) },
      ]);
    },
  );
});
