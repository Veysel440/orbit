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

  // A5b · BL-190: tek eşleme noktası burası (modül `translatePgErrors` 40P01/40001'i artık sarmaz)
  it.each([
    ['40P01 deadlock_detected', '40P01'],
    ['40001 serialization_failure', '40001'],
  ])('maps %s to a 503 UnavailableError RETRY with Retry-After 1', (_label, code) => {
    // Act
    const mapped = mapInfrastructureError(pgError(code, 'deadlock detected'));

    // Assert
    expect(mapped).toBeInstanceOf(UnavailableError);
    expect(mapped?.details).toEqual({ reason: 'RETRY' });
    expect(mapped?.retryAfterSeconds).toBe(1);
  });

  it.each([
    [
      'a Drizzle wrapper around 40P01',
      new Error('Failed query', { cause: pgError('40P01', 'deadlock detected') }),
    ],
    [
      'a module ConflictError around 40001 (legacy wrapped path)',
      Object.assign(
        new Error('Eşzamanlı değişiklik', {
          cause: new Error('Failed query', { cause: pgError('40001') }),
        }),
        { code: 'CONFLICT' },
      ),
    ],
  ])('finds the retryable SQLSTATE through the cause chain of %s', (_label, error) => {
    // Act
    const mapped = mapInfrastructureError(error);

    // Assert
    expect(mapped).toBeInstanceOf(UnavailableError);
    expect(mapped?.details).toEqual({ reason: 'RETRY' });
    expect(mapped?.cause).toBe(error);
  });

  it('does not map 23505 (unique violation) — a real conflict stays 409 (control)', () => {
    expect(mapInfrastructureError(new Error('x', { cause: pgError('23505') }))).toBeNull();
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

describe('mapInfrastructureError: cyclic cause chain returns without hanging', () => {
  it('a code-less a ↔ b cycle maps to null (500 path), not an endless scan', () => {
    // Arrange
    const { a } = cyclicPair();

    // Act
    const mapped = mapInfrastructureError(a);

    // Assert
    expect(mapped).toBeNull();
  });

  it('an a ↔ b cycle whose second link carries 40P01 still maps to 503 UnavailableError RETRY', () => {
    // Arrange
    const { a } = cyclicPair({ b: '40P01' });

    // Act
    const mapped = mapInfrastructureError(a);

    // Assert
    expect(mapped).toBeInstanceOf(UnavailableError);
    expect(mapped?.details).toEqual({ reason: 'RETRY' });
  });
});
