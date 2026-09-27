import { conditionByteLength, type GrantCondition } from '@orbit/contracts';
import { describe, expect, it } from 'vitest';

import { conditionBytes } from '../../../src/domain/scheme.js';
import { conditionBytes as oracleBytes, conditionOfBytes } from '../condition-bytes.js';

/**
 * A6a · BG-32: koşul bayt ölçüsü iki yerde ayrı ayrı yazılıydı (contracts `GrantConditionsSchema` superRefine ve
 * domain `conditionBytes`) — biri değişirse grant başına tavan (16 KiB) ile scheme bütçesi (K-49) farklı ölçer.
 * Sözleşme: tek kaynak `@orbit/contracts` `conditionByteLength` (= UTF-8 `JSON.stringify` baytı; `[]` için 2);
 * domain `conditionBytes` boş koşulu 0 sayar (koşulsuz grant bütçe tüketmez), aksi halde onu çağırır.
 * Bağımsız oracle: `test/unit/condition-bytes.ts` (üretim kodundan ayrı ikinci uygulama).
 * Kaynak tarama karşılığı (`encode(JSON.stringify(` tam 1 kez): `condition-bytes-scan.test.ts`.
 */

const CONDITIONS: Array<[string, GrantCondition[]]> = [
  ['a single ASCII clause', [{ field: 'status', in: ['open'] }]],
  ['a two-byte UTF-8 letter', [{ field: 'status', in: ['ğ'] }]],
  ['an emoji and an escaped quote', [{ field: 'labels', in: ['😀', 'a"b'] }]],
  ['five clauses at exactly 1000 bytes', conditionOfBytes(1000)],
  ['five clauses at exactly 16 KiB (CONDITION_MAX_BYTES)', conditionOfBytes(16 * 1024)],
];

describe('condition byte measure has a single source (BG-32)', () => {
  it('domain conditionBytes counts an empty condition as 0 (unconditional grant uses no budget)', () => {
    expect(conditionBytes([])).toBe(0);
  });

  it('contracts conditionByteLength of an empty condition is the JSON byte length 2 ("[]")', () => {
    expect(conditionByteLength([])).toBe(2);
  });

  it.each([
    ['ASCII-only value', [{ field: 'status', in: ['open'] }] as GrantCondition[], 34],
    [
      'two-byte ğ (UTF-16 length would be 31)',
      [{ field: 'status', in: ['ğ'] }] as GrantCondition[],
      32,
    ],
    [
      'emoji + escaped quote (UTF-16 length would be 39)',
      [{ field: 'labels', in: ['😀', 'a"b'] }] as GrantCondition[],
      41,
    ],
  ])('conditionByteLength counts UTF-8 bytes of the JSON text: %s', (_, condition, bytes) => {
    expect(conditionByteLength(condition)).toBe(bytes);
  });

  it.each(CONDITIONS)(
    'domain conditionBytes equals contracts conditionByteLength and the independent oracle: %s',
    (_, condition) => {
      // Arrange / Act
      const measured = {
        domain: conditionBytes(condition),
        contracts: conditionByteLength(condition),
      };

      // Assert
      const expected = oracleBytes(condition);
      expect(measured).toEqual({ domain: expected, contracts: expected });
    },
  );
});
