import { ValidationError, type ValidationIssue } from '@orbit/core';
import {
  CONDITION_MAX_VALUES,
  GrantConditionsSchema,
  GrantInput,
  parseOrThrow,
  type ConditionField,
} from '@orbit/contracts';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { createHarness } from '../helpers.js';

/**
 * BL-168: koşul zarfı tavanı uygulama yüzeyinden. BL-03 düzeltmesinden sonra btree'nin kazara uyguladığı
 * ~2,7 KB koşul tavanı kalktı; klausül/değer limitleri grant başına ~49 KB'a izin veriyor ve bu yük
 * authz L1/L2 cache'ine akıyor (L2 Redis rate limiter ile paylaşımlı). Sözleşme tavanı `@orbit/contracts`
 * (`CONDITION_MAX_BYTES`); burada komutların (`grants.add` / `grants.replace`) tavanı **uyguladığı** ve
 * reddin 422 + `details.reason = 'CONDITION_TOO_LARGE'` taşıdığı doğrulanır.
 *
 * Property testleri sözleşme şemasını hedefler ama burada yaşar: `@orbit/contracts` paketinde `fast-check`
 * yok (devDependency eklemek bu turun kapsamı dışında), `@orbit/authz`'de var.
 */

const MAX_BYTES = 16 * 1024;

interface RawClause {
  field: ConditionField;
  in: string[];
}

/** `GrantConditionSchema.in` öğesi: `z.string().trim().min(1).max(200)`. */
const VALUE_MAX_CHARS = 200;
const CF_FIELD = 'cf:01920000-0000-7000-8000-0000000000ff';
const FIELDS: readonly ConditionField[] = ['priority', 'issue_type', 'status', 'labels', CF_FIELD];
const CLAUSE_OVERHEAD = 19; // `{"field":"","in":[]}` yapısal yükü (k ≥ 1 değer için)
const VALUE_OVERHEAD = 3; // iki tırnak + ayırıcı virgül

function value(len: number, index: number): string {
  const suffix = String(index);
  return len > suffix.length ? `${'a'.repeat(len - suffix.length)}${suffix}` : 'a'.repeat(len);
}

/**
 * `JSON.stringify` uzunluğu **tam** `target` olan geçerli koşul (ikizi:
 * `packages/contracts/test/unit/authz-schemas.test.ts`). Hedef, klausül/değer limitleriyle
 * tutturulamazsa fırlatır.
 */
function conditionOfBytes(target: number): RawClause[] {
  const plan: Array<{ field: ConditionField; lengths: number[] }> = [];
  let size = 2;
  for (const field of FIELDS) {
    if (size >= target) break;
    const open = (plan.length > 0 ? 1 : 0) + CLAUSE_OVERHEAD + field.length;
    if (size + open + VALUE_OVERHEAD + 1 > target) break;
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

function bytesOf(condition: unknown): number {
  return Buffer.byteLength(JSON.stringify(condition), 'utf8');
}

interface ConditionDetails {
  reason?: string;
  issues?: ValidationIssue[];
}

async function rejectedWith(run: Promise<unknown>): Promise<ValidationError> {
  try {
    await run;
  } catch (error) {
    if (error instanceof ValidationError) return error;
    throw error;
  }
  throw new Error('ValidationError bekleniyordu; komut girdiyi kabul etti');
}

function detailsOf(error: ValidationError): ConditionDetails {
  return error.details as ConditionDetails;
}

describe('grants: condition size cap (BL-168)', () => {
  it('add accepts a condition serialized exactly at CONDITION_MAX_BYTES', async () => {
    // Arrange
    const h = createHarness();
    const alice = h.cmd(h.actor('alice'));
    const condition = conditionOfBytes(MAX_BYTES);

    // Act
    const grant = await h.authz.grants.add(alice, h.world.schemes.Empty.id, {
      permission: 'issue.edit',
      granteeType: 'assignee',
      condition,
    });

    // Assert
    expect(bytesOf(condition)).toBe(MAX_BYTES);
    expect(grant.condition).toHaveLength(condition.length);
  });

  it('add rejects a condition one byte over the cap with 422 + CONDITION_TOO_LARGE and publishes nothing', async () => {
    // Arrange
    const h = createHarness();
    const alice = h.cmd(h.actor('alice'));

    // Act
    const error = await rejectedWith(
      h.authz.grants.add(alice, h.world.schemes.Empty.id, {
        permission: 'issue.edit',
        granteeType: 'assignee',
        condition: conditionOfBytes(MAX_BYTES + 1),
      }),
    );

    // Assert
    expect(error.httpStatus).toBe(422);
    expect(detailsOf(error).reason).toBe('CONDITION_TOO_LARGE');
    expect(h.outbox.events).toHaveLength(0);
  });

  it('add rejects the ~49 KB envelope allowed by clause/value caps alone', async () => {
    // Arrange
    const h = createHarness();
    const alice = h.cmd(h.actor('alice'));
    const condition = FIELDS.map((field) => ({
      field,
      in: Array.from({ length: CONDITION_MAX_VALUES }, (_, i) => value(VALUE_MAX_CHARS, i)),
    }));

    // Act
    const error = await rejectedWith(
      h.authz.grants.add(alice, h.world.schemes.Empty.id, {
        permission: 'issue.edit',
        granteeType: 'assignee',
        condition,
      }),
    );

    // Assert
    expect(bytesOf(condition)).toBeGreaterThan(48 * 1024);
    expect(detailsOf(error).reason).toBe('CONDITION_TOO_LARGE');
  });

  it('replace rejects the whole set when a single grant exceeds the cap', async () => {
    // Arrange
    const h = createHarness();
    const alice = h.cmd(h.actor('alice'));

    // Act
    const error = await rejectedWith(
      h.authz.grants.replace(alice, h.world.schemes.Empty.id, {
        grants: [
          { permission: 'comment.add', granteeType: 'anyone_logged_in' },
          {
            permission: 'issue.edit',
            granteeType: 'reporter',
            condition: conditionOfBytes(MAX_BYTES + 1),
          },
        ],
      }),
    );

    // Assert
    expect(detailsOf(error).reason).toBe('CONDITION_TOO_LARGE');
    expect(await h.authz.grants.list(h.ctx(), h.world.schemes.Empty.id)).toHaveLength(0);
  });
});

// ---------- property (fast-check) ----------

const valueArb = fc.string({
  unit: fc.constantFrom('a', 'b', '9', '-', 'ü'), // boşluksuz (zod `.trim()` no-op), çok baytlı 'ü' dahil
  minLength: 1,
  maxLength: VALUE_MAX_CHARS,
});

/** Şema limitleri içinde rastgele koşul; bayt tavanını aşarsa sondan değer atılarak tavana indirilir. */
const conditionUnderCapArb = fc
  .uniqueArray(
    fc.record({
      field: fc.constantFrom(...FIELDS),
      in: fc.array(valueArb, { minLength: 1, maxLength: CONDITION_MAX_VALUES }),
    }),
    { minLength: 0, maxLength: FIELDS.length, selector: (clause) => clause.field },
  )
  .map((clauses: RawClause[]) => {
    const trimmed = clauses.map((clause) => ({ field: clause.field, in: [...clause.in] }));
    while (bytesOf(trimmed) > MAX_BYTES) {
      const largest = trimmed.reduce((a, b) => (bytesOf(a.in) >= bytesOf(b.in) ? a : b));
      largest.in.pop();
      if (largest.in.length === 0) trimmed.splice(trimmed.indexOf(largest), 1);
    }
    return trimmed;
  });

/** Her zaman tavanı aşan koşul: en küçük hâli 2 × 48 × 175 karakter ≈ 16,8 KB > 16 KB. */
const conditionOverCapArb = fc
  .uniqueArray(fc.constantFrom(...FIELDS), { minLength: 2, maxLength: FIELDS.length })
  .chain((fields) =>
    fc.tuple(
      fc.constant(fields),
      fc.integer({ min: 48, max: CONDITION_MAX_VALUES }),
      fc.integer({ min: 175, max: VALUE_MAX_CHARS }),
    ),
  )
  .map(([fields, count, len]: [ConditionField[], number, number]) =>
    fields.map((field) => ({
      field,
      in: Array.from({ length: count }, (_, i) => value(len, i)),
    })),
  );

describe('condition cap properties (fast-check)', () => {
  it('every schema-valid condition under the byte cap is accepted', () => {
    fc.assert(
      fc.property(conditionUnderCapArb, (condition) => {
        expect(bytesOf(condition)).toBeLessThanOrEqual(MAX_BYTES);
        expect(GrantConditionsSchema.safeParse(condition).success).toBe(true);
      }),
      { numRuns: 100 },
    );
  });

  it('every condition over the byte cap is rejected with CONDITION_TOO_LARGE', () => {
    fc.assert(
      fc.property(conditionOverCapArb, (condition) => {
        expect(bytesOf(condition)).toBeGreaterThan(MAX_BYTES);
        let details: ConditionDetails | undefined;
        try {
          parseOrThrow(GrantInput, {
            permission: 'issue.edit',
            granteeType: 'assignee',
            condition,
          });
        } catch (error) {
          if (!(error instanceof ValidationError)) throw error;
          details = detailsOf(error);
        }
        expect(details?.reason).toBe('CONDITION_TOO_LARGE');
      }),
      { numRuns: 50 }, // her koşum ~18-50 KB JSON üretir; 50 koşum bütçe içinde kalıyor
    );
  });
});
