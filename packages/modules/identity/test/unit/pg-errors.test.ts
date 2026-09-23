import { ConflictError, ValidationError } from '@orbit/core';
import { describe, expect, it } from 'vitest';

import { PG, pgErrorCode, translatePgErrors } from '../../src/infrastructure/pg-errors.js';

/**
 * BL-87: `pg-errors.ts` için doğrudan test yoktu. BL-03: `54000` (program_limit_exceeded) — sözleşmenin
 * izin verdiği ama btree'ye sığmayan koşul — istemci hatasıdır (422), altyapı hatası (503) ya da 500 değil.
 */

/** postgres.js hatasının şekli: `code` alanı taşıyan Error. */
const pgError = (code: string, message = 'db error') => Object.assign(new Error(message), { code });

describe('translatePgErrors', () => {
  it('maps 23505 (unique violation) to ConflictError with the caller message', async () => {
    // Act
    const error = await translatePgErrors(() => Promise.reject(pgError(PG.uniqueViolation)), {
      unique: 'Slug kullanımda',
    }).catch((e: unknown) => e);

    // Assert
    expect(error).toBeInstanceOf(ConflictError);
    expect((error as ConflictError).code).toBe('CONFLICT');
    expect((error as ConflictError).message).toBe('Slug kullanımda');
  });

  it('maps 23503 (foreign key violation) to ValidationError (422)', async () => {
    // Act
    const error = await translatePgErrors(() => Promise.reject(pgError(PG.foreignKeyViolation)), {
      foreignKey: 'Üyelik bulunamadı',
    }).catch((e: unknown) => e);

    // Assert
    expect(error).toBeInstanceOf(ValidationError);
    expect((error as ValidationError).httpStatus).toBe(422);
    expect((error as ValidationError).message).toBe('Üyelik bulunamadı');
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
    expect(error).toBeInstanceOf(ConflictError);
    expect((error as ConflictError).details).toEqual({ reason: 'RETRY' });
  });

  it('finds the SQLSTATE through a nested cause chain', async () => {
    // Arrange
    const wrapped = new Error('Failed query', {
      cause: new Error('driver', { cause: pgError(PG.uniqueViolation) }),
    });

    // Act
    const error = await translatePgErrors(() => Promise.reject(wrapped)).catch((e: unknown) => e);

    // Assert
    expect(error).toBeInstanceOf(ConflictError);
  });

  it('rethrows errors whose code is not a 5-character SQLSTATE (e.g. CONNECTION_CLOSED)', async () => {
    // Arrange
    const connectionError = pgError('CONNECTION_CLOSED', 'write CONNECTION_CLOSED');

    // Act
    const error = await translatePgErrors(() => Promise.reject(connectionError)).catch(
      (e: unknown) => e,
    );

    // Assert
    expect(error).toBe(connectionError);
  });

  it('knows 54000 as program_limit_exceeded', () => {
    // Assert — BL-03 eşlemesinin sabiti
    expect(PG).toMatchObject({ programLimitExceeded: '54000' });
  });

  it('maps 54000 (program_limit_exceeded) to a ValidationError (422) whose message leaks no value', async () => {
    // Arrange: btree'ye sığmayan koşul — sürücü mesajı satırın boyutunu ve index adını taşır
    const driverMessage =
      'index row size 3536 exceeds btree version 4 maximum 2704 for index "permission_grants_unique"';
    const driverError = pgError('54000', driverMessage);

    // Act
    const error = await translatePgErrors(() => Promise.reject(driverError)).catch(
      (e: unknown) => e,
    );

    // Assert
    expect(error).toBeInstanceOf(ValidationError);
    expect((error as ValidationError).httpStatus).toBe(422);
    expect((error as ValidationError).message).toMatch(/[çğıöşüÇĞİÖŞÜ]/); // Türkçe kullanıcı mesajı
    expect((error as ValidationError).message).not.toContain('index row size');
    expect((error as ValidationError).message).not.toContain('permission_grants_unique');
    expect(pgErrorCode(error)).toBe('54000'); // özgün hata `cause` zincirinde korunur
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
