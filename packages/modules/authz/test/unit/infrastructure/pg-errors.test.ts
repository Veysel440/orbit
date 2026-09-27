import { ConflictError, ValidationError } from '@orbit/core';
import { describe, expect, it } from 'vitest';

import { PG, pgErrorCode, translatePgErrors } from '../../../src/infrastructure/pg-errors.js';

/**
 * BL-03: `permission_grants_unique` jsonb koşulu btree sınırını aşınca `54000` — sözleşmenin izin verdiği
 * girdi, dolayısıyla 422 (ValidationError). Identity'deki kopyayla aynı sözleşme (BL-56 birleştirme adayı).
 */

/** postgres.js hatasının şekli: `code` alanı taşıyan Error. */
const pgError = (code: string, message = 'db error') => Object.assign(new Error(message), { code });

describe('translatePgErrors (authz)', () => {
  it('maps 23505 (unique violation) to ConflictError', async () => {
    // Act
    const error = await translatePgErrors(() => Promise.reject(pgError(PG.uniqueViolation)), {
      unique: 'Grant zaten var',
    }).catch((e: unknown) => e);

    // Assert
    expect(error).toBeInstanceOf(ConflictError);
    expect((error as ConflictError).message).toBe('Grant zaten var');
  });

  it('maps 23503 to ValidationError by default and to a 409 IN_USE conflict with foreignKeyAsConflict', async () => {
    // Act
    const validation = await translatePgErrors(() =>
      Promise.reject(pgError(PG.foreignKeyViolation)),
    ).catch((e: unknown) => e);
    const inUse = await translatePgErrors(() => Promise.reject(pgError(PG.foreignKeyViolation)), {
      foreignKeyAsConflict: true,
    }).catch((e: unknown) => e);

    // Assert
    expect(validation).toBeInstanceOf(ValidationError);
    expect(inUse).toBeInstanceOf(ConflictError);
    expect((inUse as ConflictError).details).toEqual({ reason: 'IN_USE' });
  });

  // A5b · BL-190: 40P01/40001 modülde SARILMAZ — ham hata aynen yükselir, apps/api `mapInfrastructureError` 503 RETRY'e
  // çevirir (tek eşleme noktası). Eski kilit: `details { reason: 'RETRY' }` taşıyan ConflictError (409).
  it.each([
    ['40P01 deadlock', '40P01'],
    ['40001 serialization failure', '40001'],
  ])(
    'rethrows %s unchanged (same object, SQLSTATE kept) for the api-level 503 RETRY mapping',
    async (_label, code) => {
      // Arrange
      const driverError = pgError(code, 'deadlock detected');

      // Act
      const error = await translatePgErrors(() => Promise.reject(driverError)).catch(
        (e: unknown) => e,
      );

      // Assert
      expect(error).toBe(driverError);
      expect(error).not.toBeInstanceOf(ConflictError);
      expect(pgErrorCode(error)).toBe(code);
    },
  );

  it('knows 54000 as program_limit_exceeded', () => {
    // Assert
    expect(PG).toMatchObject({ programLimitExceeded: '54000' });
  });

  it('maps 54000 (program_limit_exceeded) to a ValidationError (422) whose message leaks no value', async () => {
    // Arrange
    const driverError = pgError(
      '54000',
      'index row size 3536 exceeds btree version 4 maximum 2704 for index "permission_grants_unique"',
    );

    // Act
    const error = await translatePgErrors(() => Promise.reject(driverError)).catch(
      (e: unknown) => e,
    );

    // Assert
    expect(error).toBeInstanceOf(ValidationError);
    expect((error as ValidationError).httpStatus).toBe(422);
    expect((error as ValidationError).message).toMatch(/[çğıöşüÇĞİÖŞÜ]/);
    expect((error as ValidationError).message).not.toContain('index row size');
    expect((error as ValidationError).message).not.toContain('permission_grants_unique');
    expect(pgErrorCode(error)).toBe('54000');
  });

  it('maps 23514 (check_violation) to the same ValidationError: the condition size backstop must not surface as 500 (BL-168)', async () => {
    // Arrange — 0004'ün `permission_grants_condition_size_check` kısıtı (şemayı atlayan yol: scheme kopyalama)
    const driverError = pgError(
      '23514',
      'new row for relation "permission_grants" violates check constraint "permission_grants_condition_size_check"',
    );

    // Act
    const error = await translatePgErrors(() => Promise.reject(driverError)).catch(
      (e: unknown) => e,
    );

    // Assert
    expect(error).toBeInstanceOf(ValidationError);
    expect((error as ValidationError).httpStatus).toBe(422);
    expect((error as ValidationError).message).not.toContain(
      'permission_grants_condition_size_check',
    );
    expect(pgErrorCode(error)).toBe('23514');
  });
});

/**
 * A5b security LOW — `cause` zincirinde döngü koruması. `a.cause = b, b.cause = a` gerçek bir döngüdür; senkron
 * sonsuz döngü vitest zaman aşımıyla kesilemez (olay döngüsü hiç dönmez). Bu yüzden `cause` bir getter: aynı `b`/`a`
 * nesnesini döndürür ama her erişimi sayar ve CAUSE_HOP_BUDGET'i aşınca fırlatır → korumasız tarama milisaniyede
 * kırmızı biter (asılmaz); korumalı tarama (ziyaret kümesi ya da derinlik sınırı ≤ bütçe) bütçeye hiç ulaşmaz.
 */
const CAUSE_HOP_BUDGET = 10_000;

class CauseCycleTripwire extends Error {
  constructor() {
    super(`cause zinciri ${CAUSE_HOP_BUDGET} sekmeyi aştı — döngü koruması yok (sonsuz döngü)`);
  }
}

function cyclicPair(codes: { a?: string; b?: string } = {}): { a: Error; b: Error } {
  const a = Object.assign(new Error('a'), codes.a === undefined ? {} : { code: codes.a });
  const b = Object.assign(new Error('b'), codes.b === undefined ? {} : { code: codes.b });
  let hops = 0;
  const link = (from: Error, to: Error): void => {
    Object.defineProperty(from, 'cause', {
      configurable: true,
      get: () => {
        hops += 1;
        if (hops > CAUSE_HOP_BUDGET) throw new CauseCycleTripwire();
        return to;
      },
    });
  };
  link(a, b);
  link(b, a);
  return { a, b };
}

describe('pgErrorCode on a cyclic chain returns', () => {
  it('a code-less a ↔ b cycle returns null instead of scanning forever', () => {
    // Arrange
    const { a } = cyclicPair();

    // Act
    const code = pgErrorCode(a);

    // Assert
    expect(code).toBeNull();
  });

  it('an a ↔ b cycle whose second link carries 23505 returns 23505 (found before the cycle closes)', () => {
    // Arrange
    const { a } = cyclicPair({ b: PG.uniqueViolation });

    // Act
    const code = pgErrorCode(a);

    // Assert
    expect(code).toBe('23505');
  });
});
