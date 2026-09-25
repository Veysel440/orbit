import { ValidationError } from '@orbit/core';
import {
  CONDITION_MAX_BYTES,
  SCHEME_CONDITION_MAX_BYTES,
  type GrantCondition,
} from '@orbit/contracts';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { assertSchemeConditionBudget } from '../../../src/domain/scheme.js';
import { conditionBytes, conditionOfBytes, fillAt } from '../condition-bytes.js';

/**
 * A3 · K-49 / BL-175: scheme başına toplam koşul bütçesi. Ölçü grant başına
 * `TextEncoder().encode(JSON.stringify(condition)).length` (CONDITION_MAX_BYTES ile aynı), boş koşul 0 bayt,
 * toplam > `SCHEME_CONDITION_MAX_BYTES` (256 KiB) → `ValidationError` path `grants`, code `limit`.
 * Grant başına tavan 16 KiB → bütçe tam 16 dolu grant; 17. koşullu grant aşar.
 */
const BUDGET = 256 * 1024;
const FULL = 16 * 1024;

const grantsOf = (sizes: readonly number[]) =>
  sizes.map((size, i) => ({ condition: conditionOfBytes(size, fillAt(i)) }));

function rejection(run: () => void): ValidationError {
  try {
    run();
  } catch (error) {
    if (error instanceof ValidationError) return error;
    throw error;
  }
  throw new Error('ValidationError bekleniyordu; bütçe aşımı kabul edildi');
}

describe('scheme condition budget (K-49 · BL-175)', () => {
  it('SCHEME_CONDITION_MAX_BYTES is 256 KiB, i.e. 16 grants at the per-grant cap', () => {
    expect(SCHEME_CONDITION_MAX_BYTES).toBe(BUDGET);
    expect(SCHEME_CONDITION_MAX_BYTES).toBe(16 * CONDITION_MAX_BYTES);
  });

  it('a scheme exactly at the budget passes', () => {
    // Arrange
    const grants = grantsOf(Array.from({ length: 16 }, () => FULL));

    // Act
    const result = assertSchemeConditionBudget(grants);

    // Assert
    expect(grants.reduce((sum, g) => sum + conditionBytes(g.condition), 0)).toBe(BUDGET);
    expect(result).toBeUndefined();
  });

  it('one byte over the budget is rejected with ValidationError (path grants, code limit)', () => {
    // Arrange: 15 × 16 KiB + 8 192 + 8 193 = 262 145
    const grants = grantsOf([...Array.from({ length: 15 }, () => FULL), 8192, 8193]);

    // Act
    const error = rejection(() => assertSchemeConditionBudget(grants));

    // Assert
    expect(error.httpStatus).toBe(422);
    expect(error.issues).toEqual([expect.objectContaining({ path: 'grants', code: 'limit' })]);
  });

  it('unconditioned grants cost 0 bytes: a full budget plus 1 000 empty conditions still passes', () => {
    // Arrange: `[]` 2 bayt sayılsaydı 2 000 bayt aşım olurdu
    const grants = [
      ...grantsOf(Array.from({ length: 16 }, () => FULL)),
      ...Array.from({ length: 1000 }, () => ({ condition: [] as GrantCondition[] })),
    ];

    // Act
    const result = assertSchemeConditionBudget(grants);

    // Assert
    expect(result).toBeUndefined();
  });

  it('an empty grant list passes', () => {
    expect(assertSchemeConditionBudget([])).toBeUndefined();
  });

  it('counts UTF-8 bytes, not UTF-16 length: multibyte values over the byte budget are rejected', () => {
    // Arrange: 'ü' = 2 bayt; JSON uzunluğu bütçenin yarısı civarında, bayt uzunluğu bütçenin üstünde
    const values = Array.from({ length: Math.ceil(BUDGET / 400) }, () => 'ü'.repeat(200));
    const condition: GrantCondition[] = [{ field: 'labels', in: values }];
    expect(conditionBytes(condition)).toBeGreaterThan(BUDGET);
    expect(JSON.stringify(condition).length).toBeLessThan(BUDGET);

    // Act
    const error = rejection(() => assertSchemeConditionBudget([{ condition }]));

    // Assert
    expect(error.issues).toEqual([expect.objectContaining({ path: 'grants', code: 'limit' })]);
  });
});

/** Ulaşılabilir hedef (builder 1–3 baytlık boşluklara düşemez): aşağı doğru ilk tutturulabilen boyut. */
function reachable(target: number): number {
  for (let t = target; t > 40; t -= 1) {
    try {
      conditionOfBytes(t);
      return t;
    } catch {
      // boşluk: bir alt boyutu dene
    }
  }
  return 40;
}

describe('scheme condition budget property (fast-check)', () => {
  it('accepts a grant set if and only if its summed UTF-8 condition bytes stay within the budget', () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 8_000, max: FULL }).map(reachable), {
          minLength: 10,
          maxLength: 24,
        }),
        (sizes) => {
          const grants = grantsOf(sizes);
          const total = sizes.reduce((sum, size) => sum + size, 0);
          let rejected = false;
          try {
            assertSchemeConditionBudget(grants);
          } catch (error) {
            if (!(error instanceof ValidationError)) throw error;
            rejected = true;
          }
          expect(rejected).toBe(total > BUDGET);
        },
      ),
      { numRuns: 50 }, // koşum başına 10–24 × 8–16 KiB koşul üretir; 50 koşum ≈ bütçe sınırının iki yanını da örnekler
    );
  });
});
