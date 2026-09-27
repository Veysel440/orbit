import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import {
  AppError,
  ConflictError,
  ForbiddenError,
  InternalError,
  NotFoundError,
  RateLimitedError,
  UnauthorizedError,
  UnavailableError,
  ValidationError,
  describeError,
  isAppError,
  toAppError,
} from '../../src/index.js';

/** drizzle-orm/errors.js ile birebir: `name` atanmaz ('Error' kalır); `class` → `constructor.name` 'DrizzleQueryError'. */
class DrizzleQueryError extends Error {
  query: string;
  params: unknown[];
  constructor(query: string, params: unknown[], cause?: unknown) {
    super(`Failed query: ${query}\nparams: ${params}`);
    this.query = query;
    this.params = params;
    this.cause = cause;
  }
}

/** postgres.js `PostgresError` şekli: SQLSTATE `code`. */
class PostgresError extends Error {
  code?: string;
}

const pg = (message: string, code: string): PostgresError =>
  Object.assign(new PostgresError(message), { code });

const QUERY = 'select * from users where email = $1';
const EMAIL = 'alice@acme.test';
const drizzleTimeout = (): DrizzleQueryError =>
  new DrizzleQueryError(
    QUERY,
    [EMAIL],
    pg('canceling statement due to statement timeout', '57014'),
  );

/** Sürücü metni / bağlı değer / params etiketi: log ve DLQ'ya giden hiçbir tanımda bulunmamalı. */
const LEAK_RE = /Failed query|alice@acme\.test|params/;

describe('AppError hierarchy', () => {
  it.each([
    [new NotFoundError(), 'NOT_FOUND', 404],
    [new UnauthorizedError(), 'UNAUTHORIZED', 401],
    [new ForbiddenError(), 'FORBIDDEN', 403],
    [new ValidationError(), 'VALIDATION', 422],
    [new ConflictError(), 'CONFLICT', 409],
    [new InternalError(), 'INTERNAL', 500],
  ])('%s carries code %s and http status %d', (error, code, status) => {
    expect(error).toBeInstanceOf(AppError);
    expect(error).toBeInstanceOf(Error);
    expect(error.code).toBe(code);
    expect(error.httpStatus).toBe(status);
  });

  it('uses the concrete class name as error.name', () => {
    expect(new NotFoundError().name).toBe('NotFoundError');
    expect(new ConflictError('x').name).toBe('ConflictError');
  });

  it('keeps message, cause and details', () => {
    const cause = new Error('db down');
    const error = new ConflictError('version mismatch', {
      cause,
      details: { expected: 3, actual: 4 },
    });

    expect(error.message).toBe('version mismatch');
    expect(error.cause).toBe(cause);
    expect(error.details).toEqual({ expected: 3, actual: 4 });
  });

  it('serializes to { code, message, details } and omits undefined details', () => {
    expect(new NotFoundError('Issue ORB-1 not found').toJSON()).toEqual({
      code: 'NOT_FOUND',
      message: 'Issue ORB-1 not found',
    });
    expect(
      JSON.parse(
        JSON.stringify(new ForbiddenError('no', { details: { permission: 'issue.edit' } })),
      ),
    ).toEqual({
      code: 'FORBIDDEN',
      message: 'no',
      details: { permission: 'issue.edit' },
    });
  });

  it('ValidationError exposes issues both as property and as details', () => {
    const issues = [{ path: 'summary', message: 'required' }];
    const error = new ValidationError('Validation failed', issues);

    expect(error.issues).toEqual(issues);
    expect(error.details).toEqual({ issues });
    expect(error.toJSON().details).toEqual({ issues });
  });

  it('ValidationError explicit details override the issues wrapper', () => {
    const error = new ValidationError('x', [], { details: { custom: true } });
    expect(error.details).toEqual({ custom: true });
  });
});

describe('AppError.toJSON masks 5xx messages (BL-20)', () => {
  it('InternalError (500) serializes to { code, message: "Internal error" } — driver text and details never leave the process', () => {
    // Arrange
    const error = new InternalError(`Failed query: ${QUERY}\nparams: ${EMAIL}`, {
      details: { constraint: 'users_email' },
    });
    // Act
    const json = error.toJSON();
    // Assert
    expect(json).toEqual({ code: 'INTERNAL', message: 'Internal error' });
    expect(JSON.parse(JSON.stringify(error))).toEqual({
      code: 'INTERNAL',
      message: 'Internal error',
    });
    expect(JSON.stringify(error)).not.toMatch(LEAK_RE);
  });

  it('UnavailableError (503) is the exception: fixed message and reason details are safe and kept', () => {
    expect(new UnavailableError('TIMEOUT').toJSON()).toEqual({
      code: 'UNAVAILABLE',
      message: 'Request timed out; retry',
      details: { reason: 'TIMEOUT' },
    });
    expect(new UnavailableError('CONNECTION', { cause: drizzleTimeout() }).toJSON()).toEqual({
      code: 'UNAVAILABLE',
      message: 'Service temporarily unavailable',
      details: { reason: 'CONNECTION' },
    });
  });

  // A5b · BL-190: deadlock (40P01) / serialization (40001) → 503 RETRY (tx geri alındı → her istek tekrar güvenli)
  it("UnavailableError('RETRY') carries details { reason: 'RETRY' }, Retry-After 1 s and a fixed, exposed message without driver text", () => {
    // Arrange
    const deadlock = new DrizzleQueryError(
      'update users set name = $1 where email = $2',
      ['Alice', EMAIL],
      pg('deadlock detected', '40P01'),
    );

    // Act
    const bare = new UnavailableError('RETRY');
    const wrapping = new UnavailableError('RETRY', { cause: deadlock });

    // Assert
    expect(bare.details).toEqual({ reason: 'RETRY' });
    expect(bare.retryAfterSeconds).toBe(1);
    expect(bare.httpStatus).toBe(503);
    expect(bare.exposesMessage).toBe(true);
    expect(wrapping.message).toBe(bare.message); // sabit: sebepten bağımsız
    expect(wrapping.toJSON()).toEqual({
      code: 'UNAVAILABLE',
      message: bare.message,
      details: { reason: 'RETRY' },
    });
    expect(JSON.stringify(wrapping.toJSON())).not.toMatch(/deadlock|update users|Alice|40P01/);
    expect(JSON.stringify(wrapping.toJSON())).not.toMatch(LEAK_RE);
  });

  it('4xx errors keep message and details unchanged', () => {
    expect(new ConflictError('version mismatch', { details: { expected: 3 } }).toJSON()).toEqual({
      code: 'CONFLICT',
      message: 'version mismatch',
      details: { expected: 3 },
    });
    expect(
      new RateLimitedError('Too many requests', {
        details: { group: 'auth', scope: 'ip', retryAfterMs: 1000 },
      }).toJSON(),
    ).toEqual({
      code: 'RATE_LIMITED',
      message: 'Too many requests',
      details: { group: 'auth', scope: 'ip', retryAfterMs: 1000 },
    });
  });
});

describe('describeError (BL-20: log/DLQ-safe one-line description)', () => {
  it.each([
    ['a plain Error', new Error('handler failure #3'), 'INTERNAL (Error)'],
    [
      'a Drizzle-like error with a PostgresError cause (code after the name)',
      drizzleTimeout(),
      'INTERNAL (DrizzleQueryError ← PostgresError 57014)',
    ],
    [
      'a 4xx AppError (message is client-safe, so it is included)',
      new NotFoundError('Kullanıcı bulunamadı'),
      'NOT_FOUND: Kullanıcı bulunamadı',
    ],
    [
      'UnavailableError wrapping a Drizzle error (503 message is fixed → included, chain follows)',
      new UnavailableError('TIMEOUT', { cause: drizzleTimeout() }),
      'UNAVAILABLE: Request timed out; retry (DrizzleQueryError ← PostgresError 57014)',
    ],
    ['a thrown string (no chain)', 'oops', 'INTERNAL'],
    ['a thrown number (no chain)', 42, 'INTERNAL'],
    [
      'InternalError with a TypeError cause (5xx message hidden, chain shown)',
      new InternalError('x', { cause: new TypeError('t') }),
      'INTERNAL (TypeError)',
    ],
    [
      'ConflictError with a 23505 cause',
      new ConflictError('dup', { cause: pg('duplicate key', '23505') }),
      'CONFLICT: dup (PostgresError 23505)',
    ],
    [
      'an anonymous class (empty constructor.name → falls back to name)',
      new (class extends Error {})('x'),
      'INTERNAL (Error)',
    ],
    [
      'an error whose cause is a plain object (chain stops at non-errors; object fields never printed)',
      Object.assign(new Error('unexpected response'), {
        code: 'OAUTH_RESPONSE_IS_NOT_CONFORM',
        cause: { claims: { email: EMAIL } },
      }),
      'INTERNAL (Error OAUTH_RESPONSE_IS_NOT_CONFORM)',
    ],
  ])('describes %s', (_, value, expected) => {
    const described = describeError(value);
    expect(described).toBe(expected);
    expect(described).not.toMatch(LEAK_RE);
  });

  it('caps the cause chain at 8 links', () => {
    // Arrange — 10 halkalı zincir
    let chain: Error = new Error('l0');
    for (let i = 1; i < 10; i += 1) chain = new Error(`l${i}`, { cause: chain });
    // Act + Assert
    expect(describeError(chain)).toBe(
      `INTERNAL (${Array.from({ length: 8 }, () => 'Error').join(' ← ')})`,
    );
  });

  it('terminates on a circular cause chain', () => {
    // Arrange
    const a = new Error('a');
    const b = new Error('b', { cause: a });
    a.cause = b;
    // Act + Assert
    expect(() => describeError(a)).not.toThrow();
    expect(describeError(a).split('←').length).toBeLessThanOrEqual(8);
  });

  it('never carries the wrapped driver message, bound values or the params label', () => {
    const wrapped = toAppError(drizzleTimeout());
    expect(describeError(wrapped)).toBe('INTERNAL (DrizzleQueryError ← PostgresError 57014)');
    expect(describeError(wrapped)).not.toMatch(LEAK_RE);
  });

  it('property: a plain Error is always described as "INTERNAL (Error)" — its message never leaks, whatever it contains', () => {
    fc.assert(
      fc.property(fc.string({ minLength: 1, maxLength: 200 }), (message) => {
        expect(describeError(new Error(message))).toBe('INTERNAL (Error)');
        expect(describeError(toAppError(new Error(message)))).toBe('INTERNAL (Error)');
      }),
      { numRuns: 100 },
    );
  });

  it('property: the printed chain has min(depth + 1, 8) links for any cause depth 0..20', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 20 }), (depth) => {
        let chain: Error = new Error('l0');
        for (let i = 1; i <= depth; i += 1) chain = new Error(`l${i}`, { cause: chain });
        expect(describeError(chain).split(' ← ')).toHaveLength(Math.min(depth + 1, 8));
      }),
      { numRuns: 100 },
    );
  });
});

describe('isAppError / toAppError', () => {
  it('recognizes AppError instances only', () => {
    expect(isAppError(new NotFoundError())).toBe(true);
    expect(isAppError(new Error('plain'))).toBe(false);
    expect(isAppError('NOT_FOUND')).toBe(false);
    expect(isAppError(null)).toBe(false);
  });

  it('returns the same instance for an AppError', () => {
    const error = new ForbiddenError();
    expect(toAppError(error)).toBe(error);
  });

  // BL-20 / BL-33: sürücü metni InternalError.message'a KOPYALANMAZ (eski `toBe('boom')` kilidi ters yöndeydi)
  it('wraps plain errors as InternalError with the fixed message "Internal error", keeping the cause', () => {
    const plain = new TypeError('boom');
    const wrapped = toAppError(plain);

    expect(wrapped).toBeInstanceOf(InternalError);
    expect(wrapped.message).toBe('Internal error');
    expect(wrapped.cause).toBe(plain);
  });

  it('wraps non-error throw values with the fixed message and the raw value as cause', () => {
    expect(toAppError('oops').message).toBe('Internal error');
    expect(toAppError('oops').cause).toBe('oops');
    expect(toAppError(42).message).toBe('Internal error');
    expect(toAppError(42).cause).toBe(42);
  });

  it('wrapping a Drizzle-like error copies neither the query nor the bound values into message or JSON', () => {
    const wrapped = toAppError(drizzleTimeout());
    expect(wrapped.message).toBe('Internal error');
    expect(wrapped.message).not.toMatch(LEAK_RE);
    expect(JSON.stringify(wrapped)).not.toMatch(LEAK_RE);
    expect(wrapped.cause).toBeInstanceOf(DrizzleQueryError);
  });
});
