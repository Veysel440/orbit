import { UnavailableError } from '@orbit/core';
import { describe, expect, it } from 'vitest';

import { mapInfrastructureError } from '../../src/plugins/infra-errors.js';

/**
 * BL-03 kontrol testi: `54000` (program_limit_exceeded) bir ALTYAPI hatası değildir — istemcinin
 * gönderdiği koşul btree'ye sığmıyordur. Modül katmanı 422'ye çevirir; bu katman 503'e ÇEVİRMEZ.
 */

const pgError = (code: string, message = 'db error') => Object.assign(new Error(message), { code });

describe('mapInfrastructureError', () => {
  it('does not map 54000 (program_limit_exceeded) to 503 — it is a client-input error', () => {
    // Act
    const mapped = mapInfrastructureError(
      pgError('54000', 'index row size 3536 exceeds btree version 4 maximum 2704'),
    );

    // Assert
    expect(mapped).toBeNull();
  });

  it('does not map a wrapped 54000 either (cause chain)', () => {
    // Arrange
    const wrapped = new Error('Failed query', { cause: pgError('54000') });

    // Act & Assert
    expect(mapInfrastructureError(wrapped)).toBeNull();
  });

  it.each([
    ['57014 statement timeout', '57014', 'TIMEOUT'],
    ['25P03 idle in transaction', '25P03', 'CONNECTION'],
    ['CONNECTION_CLOSED', 'CONNECTION_CLOSED', 'CONNECTION'],
  ])('still maps %s to a 503 UnavailableError (%s)', (_label, code, reason) => {
    // Act
    const mapped = mapInfrastructureError(pgError(code));

    // Assert
    expect(mapped).toBeInstanceOf(UnavailableError);
    expect(mapped?.details).toEqual({ reason });
    expect(mapped?.httpStatus).toBe(503);
  });
});
