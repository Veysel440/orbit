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

  it.each([
    ['40P01 deadlock', PG.deadlockDetected],
    ['40001 serialization failure', PG.serializationFailure],
  ])('maps %s to a retryable ConflictError', async (_label, code) => {
    // Act
    const error = await translatePgErrors(() => Promise.reject(pgError(code))).catch(
      (e: unknown) => e,
    );

    // Assert
    expect((error as ConflictError).details).toEqual({ reason: 'RETRY' });
  });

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
