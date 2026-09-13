import { describe, expect, it } from 'vitest';

import {
  AppError,
  ConflictError,
  ForbiddenError,
  InternalError,
  NotFoundError,
  UnauthorizedError,
  ValidationError,
  isAppError,
  toAppError,
} from '../../src/index.js';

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

  it('wraps plain errors as InternalError keeping the cause', () => {
    const plain = new TypeError('boom');
    const wrapped = toAppError(plain);

    expect(wrapped).toBeInstanceOf(InternalError);
    expect(wrapped.message).toBe('boom');
    expect(wrapped.cause).toBe(plain);
  });

  it('wraps non-error throw values', () => {
    expect(toAppError('oops').message).toBe('oops');
    expect(toAppError(42).message).toBe('Unknown error');
    expect(toAppError(42).cause).toBe(42);
  });
});
