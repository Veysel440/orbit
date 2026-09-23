import { ValidationError, type ValidationIssue } from '@orbit/core';
import { describe, expect, it } from 'vitest';

import * as authzContracts from '../../src/authz.js';
import {
  CONDITION_MAX_CLAUSES,
  CONDITION_MAX_VALUES,
  GrantConditionsSchema,
  GrantInput,
} from '../../src/authz.js';
import { parseOrThrow } from '../../src/validation.js';

/**
 * authz koşul sözleşmesi (BL-32: `authz.ts` test edilmiyordu) ve BL-168 tavanı.
 *
 * BL-03 düzeltmesi `permission_grants` UNIQUE'ini jsonb `condition`'dan hash'e taşıyınca btree'nin
 * uyguladığı **kazara** ~2,7 KB koşul tavanı kalktı: klausül/değer limitleri tek başına grant başına
 * ~49 KB'a izin veriyor (aşağıda ölçülüyor) ve bu yük authz L1/L2 cache'ine sınırsız akıyor. Sözleşme
 * tavanı: serileştirilmiş `CONDITION_MAX_BYTES` (UTF-8 bayt) + `CONDITION_MAX_DEPTH`; red 422
 * `ValidationError` + `details.reason = 'CONDITION_TOO_LARGE'` (emsal: `cursorInvalidError` →
 * `CURSOR_INVALID`).
 */

/**
 * Sabitler henüz eklenmediyse named import dosyanın TAMAMINI yüklenemez yapardı (mevcut limitlerin
 * regresyon testleri de kırmızıya döner); namespace okuması red/yeşil ayrımını korur.
 */
const caps = authzContracts as unknown as {
  CONDITION_MAX_BYTES?: number;
  CONDITION_MAX_DEPTH?: number;
};
const MAX_BYTES = caps.CONDITION_MAX_BYTES ?? 16 * 1024;
const MAX_DEPTH = caps.CONDITION_MAX_DEPTH ?? 4;

// ---------- bayt-tam koşul üreteci ----------

interface RawClause {
  field: string;
  in: string[];
}

/** `GrantConditionSchema.in` öğesi: `z.string().trim().min(1).max(200)`. */
const VALUE_MAX_CHARS = 200;
/** 5. klausül için `cf:<uuid>` (CONDITION_FIELD_RE); sabit uuid → deterministik uzunluk. */
const CF_FIELD = 'cf:01920000-0000-7000-8000-0000000000ff';
const FIELDS = ['priority', 'issue_type', 'status', 'labels', CF_FIELD] as const;

/** `{"field":"F","in":[…]}` yapısal yükü (k ≥ 1 değer için), alan adı ve değerler hariç. */
const CLAUSE_OVERHEAD = 19;
/** Her değer: iki tırnak + ayırıcı virgül. */
const VALUE_OVERHEAD = 3;

/** Sabit alfabe (`a…`) + sıra eki → aynı klausül içinde benzersiz, uzunluğu tam `len`. */
function value(len: number, index: number): string {
  const suffix = String(index);
  return len > suffix.length ? `${'a'.repeat(len - suffix.length)}${suffix}` : 'a'.repeat(len);
}

/**
 * `JSON.stringify` uzunluğu **tam** `target` olan geçerli bir koşul (≤ 5 klausül, klausül başına ≤ 50
 * değer, değer ≤ 200 karakter). Hedef bu limitlerle tutturulamazsa fırlatır — sınır ±1 testleri sessizce
 * anlamsızlaşmasın.
 */
function conditionOfBytes(target: number): RawClause[] {
  const plan: Array<{ field: string; lengths: number[] }> = [];
  let size = 2; // `[` + `]`
  for (const field of FIELDS) {
    if (size >= target) break;
    const separator = plan.length > 0 ? 1 : 0;
    const open = separator + CLAUSE_OVERHEAD + field.length;
    if (size + open + VALUE_OVERHEAD + 1 > target) break; // bu klausül tek değerle bile sığmıyor
    size += open;
    const lengths: number[] = [];
    while (lengths.length < CONDITION_MAX_VALUES && size < target) {
      const room = target - size - VALUE_OVERHEAD;
      if (room < 1) break;
      const len = Math.min(VALUE_MAX_CHARS, room);
      lengths.push(len);
      size += VALUE_OVERHEAD + len;
    }
    plan.push({ field, lengths });
  }
  if (size !== target) throw new Error(`conditionOfBytes(${target}): ${size} bayt üretildi`);
  return plan.map(({ field, lengths }) => ({ field, in: lengths.map(value) }));
}

/** Klausül/değer limitlerinin izin verdiği en büyük zarf: 5 × 50 × 200 karakter. */
function maxEnvelopeCondition(): RawClause[] {
  return FIELDS.map((field) => ({
    field,
    in: Array.from({ length: CONDITION_MAX_VALUES }, (_, i) => value(VALUE_MAX_CHARS, i)),
  }));
}

function bytesOf(condition: unknown): number {
  return Buffer.byteLength(JSON.stringify(condition), 'utf8');
}

/** `JSON.stringify` çıktısındaki iç içe geçme derinliği (bağımsız ikinci uygulama). */
function jsonDepth(node: unknown): number {
  if (Array.isArray(node)) {
    return 1 + node.reduce<number>((max, item) => Math.max(max, jsonDepth(item)), 0);
  }
  if (node !== null && typeof node === 'object') {
    return 1 + Object.values(node).reduce<number>((max, item) => Math.max(max, jsonDepth(item)), 0);
  }
  return 1;
}

// ---------- hata yardımcıları ----------

interface ConditionDetails {
  reason?: string;
  issues?: ValidationIssue[];
}

function validationErrorOf(run: () => unknown): ValidationError {
  try {
    run();
  } catch (error) {
    if (error instanceof ValidationError) return error;
    throw error;
  }
  throw new Error('ValidationError bekleniyordu; girdi kabul edildi');
}

function detailsOf(error: ValidationError): ConditionDetails {
  return error.details as ConditionDetails;
}

const okCondition = (condition: unknown): boolean =>
  GrantConditionsSchema.safeParse(condition).success;

const grantWith = (condition: unknown): unknown => ({
  permission: 'issue.edit',
  granteeType: 'assignee',
  condition,
});

// ---------- testler ----------

describe('condition caps (BL-168)', () => {
  it('exposes a 16 KiB serialized byte cap and a depth cap of 4', () => {
    // Assert
    expect(caps.CONDITION_MAX_BYTES).toBe(16 * 1024);
    expect(caps.CONDITION_MAX_DEPTH).toBe(4);
  });

  it('keeps the pre-existing clause/value caps (5 clauses, 50 values)', () => {
    // Assert
    expect(CONDITION_MAX_CLAUSES).toBe(5);
    expect(CONDITION_MAX_VALUES).toBe(50);
  });

  it('conditionOfBytes builds ASCII conditions whose serialization is byte-exact', () => {
    // Act
    const atCap = conditionOfBytes(MAX_BYTES);
    const overCap = conditionOfBytes(MAX_BYTES + 1);

    // Assert
    expect(JSON.stringify(atCap).length).toBe(MAX_BYTES);
    expect(bytesOf(atCap)).toBe(MAX_BYTES);
    expect(bytesOf(overCap)).toBe(MAX_BYTES + 1);
    expect(atCap.every((c) => new Set(c.in).size === c.in.length)).toBe(true);
  });

  it('accepts a condition serialized to exactly CONDITION_MAX_BYTES', () => {
    // Arrange
    const condition = conditionOfBytes(MAX_BYTES);

    // Act
    const parsed = GrantConditionsSchema.safeParse(condition);

    // Assert
    expect(bytesOf(condition)).toBe(MAX_BYTES);
    expect(parsed.success).toBe(true);
  });

  it('rejects a condition one byte over CONDITION_MAX_BYTES with reason CONDITION_TOO_LARGE', () => {
    // Arrange
    const condition = conditionOfBytes(MAX_BYTES + 1);

    // Act
    const error = validationErrorOf(() => parseOrThrow(GrantInput, grantWith(condition)));

    // Assert
    expect(bytesOf(condition)).toBe(MAX_BYTES + 1);
    expect(detailsOf(error).reason).toBe('CONDITION_TOO_LARGE');
  });

  it('carries the offending path in details.issues when the byte cap is exceeded', () => {
    // Act
    const error = validationErrorOf(() =>
      parseOrThrow(GrantInput, grantWith(conditionOfBytes(MAX_BYTES + 1))),
    );

    // Assert
    expect(error.httpStatus).toBe(422);
    expect(detailsOf(error).issues ?? []).not.toHaveLength(0);
    expect(error.issues.map((issue) => issue.path)).toContain('condition');
  });

  it('counts UTF-8 bytes, not characters: 16384 chars of "ü" (~32 KB) is rejected', () => {
    // Arrange: karakter sayısı tam tavanda, bayt sayısı iki katına yakın
    const condition = conditionOfBytes(MAX_BYTES).map((clause) => ({
      field: clause.field,
      in: clause.in.map((v) => v.replaceAll('a', 'ü')),
    }));

    // Act
    const error = validationErrorOf(() => parseOrThrow(GrantInput, grantWith(condition)));

    // Assert
    expect(JSON.stringify(condition).length).toBe(MAX_BYTES); // karakterle ölçülse geçerdi
    expect(bytesOf(condition)).toBeGreaterThan(MAX_BYTES);
    expect(detailsOf(error).reason).toBe('CONDITION_TOO_LARGE');
  });

  it('rejects the ~49 KB envelope that clause/value caps alone still allow (BL-168 regression)', () => {
    // Arrange
    const condition = maxEnvelopeCondition();

    // Act
    const error = validationErrorOf(() => parseOrThrow(GrantInput, grantWith(condition)));

    // Assert
    expect(bytesOf(condition)).toBeGreaterThan(48 * 1024); // kayıt: ölçülen zarf ~49,7 KB
    expect(detailsOf(error).reason).toBe('CONDITION_TOO_LARGE');
  });

  it('does not tag generic validation failures with CONDITION_TOO_LARGE', () => {
    // Arrange: küçük ama klausül sayısı aşan koşul
    const condition = Array.from({ length: CONDITION_MAX_CLAUSES + 1 }, (_, i) => ({
      field: `cf:0192a9c6-0000-7000-8000-00000000000${i}`,
      in: ['x'],
    }));

    // Act
    const error = validationErrorOf(() => parseOrThrow(GrantInput, grantWith(condition)));

    // Assert
    expect(detailsOf(error).reason).toBeUndefined();
    expect(error.issues).not.toHaveLength(0);
  });
});

describe('condition depth (BL-168)', () => {
  it('a legitimate condition stays within CONDITION_MAX_DEPTH', () => {
    // Arrange
    const condition = [{ field: 'priority', in: ['low', 'medium'] }];

    // Assert
    expect(jsonDepth(condition)).toBeLessThanOrEqual(MAX_DEPTH);
    expect(okCondition(condition)).toBe(true);
  });

  it('rejects a nested array where a value string is expected', () => {
    // Act
    const error = validationErrorOf(() =>
      parseOrThrow(GrantInput, grantWith([{ field: 'priority', in: [['low']] }])),
    );

    // Assert
    expect(error).toBeInstanceOf(ValidationError);
    expect(error.issues).not.toHaveLength(0);
  });

  it('rejects a nested object smuggled into a clause (strict)', () => {
    // Act
    const error = validationErrorOf(() =>
      parseOrThrow(
        GrantInput,
        grantWith([{ field: 'priority', in: ['low'], meta: { a: { b: { c: 1 } } } }]),
      ),
    );

    // Assert
    expect(error).toBeInstanceOf(ValidationError);
    expect(error.issues).not.toHaveLength(0);
  });
});

describe('GrantConditionsSchema pre-existing limits (regression)', () => {
  it('treats [] as unconditional and accepts it', () => {
    // Assert
    expect(GrantConditionsSchema.parse([])).toEqual([]);
  });

  it('accepts 5 clauses and rejects 6', () => {
    // Arrange
    const clauses = (n: number): RawClause[] =>
      Array.from({ length: n }, (_, i) => ({
        field: `cf:0192a9c6-0000-7000-8000-00000000000${i}`,
        in: ['x'],
      }));

    // Assert
    expect(okCondition(clauses(CONDITION_MAX_CLAUSES))).toBe(true);
    expect(okCondition(clauses(CONDITION_MAX_CLAUSES + 1))).toBe(false);
  });

  it('accepts 50 values in a clause and rejects 51', () => {
    // Arrange
    const values = (n: number): RawClause[] => [
      { field: 'labels', in: Array.from({ length: n }, (_, i) => `v${i}`) },
    ];

    // Assert
    expect(okCondition(values(CONDITION_MAX_VALUES))).toBe(true);
    expect(okCondition(values(CONDITION_MAX_VALUES + 1))).toBe(false);
  });

  it('accepts a 200-character value and rejects 201', () => {
    // Assert
    expect(okCondition([{ field: 'status', in: ['a'.repeat(VALUE_MAX_CHARS)] }])).toBe(true);
    expect(okCondition([{ field: 'status', in: ['a'.repeat(VALUE_MAX_CHARS + 1)] }])).toBe(false);
  });

  it('rejects the same field twice (clauses are ANDed, fields are unique)', () => {
    // Assert
    expect(
      okCondition([
        { field: 'priority', in: ['low'] },
        { field: 'priority', in: ['high'] },
      ]),
    ).toBe(false);
  });

  it.each([
    ['unknown field', [{ field: 'colour', in: ['x'] }]],
    ['empty in', [{ field: 'priority', in: [] }]],
    ['empty value', [{ field: 'priority', in: [''] }]],
    ['extra key (strict)', [{ field: 'priority', in: ['x'], extra: 1 }]],
    ['clause is not an object', ['priority']],
    ['condition is not an array', { field: 'priority', in: ['x'] }],
  ])('rejects %s', (_label, condition) => {
    // Assert
    expect(okCondition(condition)).toBe(false);
  });
});

describe('GrantInput surface', () => {
  it('accepts a grant whose condition sits exactly at the byte cap', () => {
    // Arrange
    const input = grantWith(conditionOfBytes(MAX_BYTES));

    // Act
    const parsed = parseOrThrow(GrantInput, input);

    // Assert
    expect(parsed.condition).toHaveLength(2);
    expect(bytesOf(parsed.condition)).toBe(MAX_BYTES);
  });

  it('accepts a grant without a condition', () => {
    // Assert
    expect(
      parseOrThrow(GrantInput, { permission: 'comment.add', granteeType: 'anyone_logged_in' }),
    ).toEqual({ permission: 'comment.add', granteeType: 'anyone_logged_in' });
  });
});
