import { describe, expect, it } from 'vitest';

import {
  ConflictError,
  InternalError,
  NotFoundError,
  all,
  andThen,
  err,
  fromPromise,
  fromThrowable,
  isErr,
  isOk,
  map,
  mapErr,
  ok,
  unwrap,
  unwrapOr,
  type Result,
} from '../../src/index.js';

describe('Result constructors and guards', () => {
  it('ok() wraps a value, ok() with no args is Ok<void>', () => {
    expect(ok(1)).toEqual({ ok: true, value: 1 });
    expect(ok()).toEqual({ ok: true, value: undefined });
  });

  it('err() wraps an error value', () => {
    const error = new NotFoundError();
    expect(err(error)).toEqual({ ok: false, error });
  });

  it('isOk / isErr narrow the union', () => {
    const result: Result<number, string> = Math.random() > 2 ? err('never') : ok(5);
    if (isOk(result)) {
      expect(result.value).toBe(5);
    } else {
      throw new Error('unreachable');
    }
    expect(isErr(err('x'))).toBe(true);
    expect(isErr(ok('x'))).toBe(false);
  });
});

describe('Result combinators', () => {
  it('map transforms the value and passes errors through', () => {
    expect(map(ok(2), (n) => n * 2)).toEqual(ok(4));
    const failure = err('bad');
    expect(map(failure, (n: number) => n * 2)).toBe(failure);
  });

  it('mapErr transforms the error and passes values through', () => {
    expect(mapErr(err('bad'), (e) => e.toUpperCase())).toEqual(err('BAD'));
    const success = ok(1);
    expect(mapErr(success, () => 'x')).toBe(success);
  });

  it('andThen chains and short-circuits', () => {
    const parse = (s: string): Result<number, string> =>
      Number.isNaN(Number(s)) ? err(`not a number: ${s}`) : ok(Number(s));
    const positive = (n: number): Result<number, string> => (n > 0 ? ok(n) : err('not positive'));

    expect(andThen(parse('4'), positive)).toEqual(ok(4));
    expect(andThen(parse('-4'), positive)).toEqual(err('not positive'));
    expect(andThen(parse('abc'), positive)).toEqual(err('not a number: abc'));
  });

  it('all collects values or returns the first error', () => {
    expect(all([ok(1), ok(2), ok(3)])).toEqual(ok([1, 2, 3]));
    expect(all<number, string>([ok(1), err('first'), err('second')])).toEqual(err('first'));
    expect(all([])).toEqual(ok([]));
  });
});

describe('unwrap helpers', () => {
  it('unwrap returns the value', () => {
    expect(unwrap(ok('v'))).toBe('v');
  });

  it('unwrap throws AppError values as-is', () => {
    const error = new ConflictError('version');
    expect(() => unwrap(err(error))).toThrow(error);
  });

  it('unwrap wraps non-Error error values into InternalError', () => {
    expect(() => unwrap(err('plain string'))).toThrow(InternalError);
  });

  it('unwrapOr returns the fallback on error', () => {
    expect(unwrapOr(err('x'), 9)).toBe(9);
    expect(unwrapOr(ok(1), 9)).toBe(1);
  });
});

describe('fromThrowable / fromPromise', () => {
  it('captures sync results and thrown errors', () => {
    expect(fromThrowable(() => 42)).toEqual(ok(42));

    const result = fromThrowable(() => {
      throw new NotFoundError('gone');
    });
    expect(isErr(result) && result.error).toBeInstanceOf(NotFoundError);

    const wrapped = fromThrowable(() => {
      throw new RangeError('range');
    });
    expect(isErr(wrapped) && wrapped.error).toBeInstanceOf(InternalError);
  });

  it('captures resolved and rejected promises', async () => {
    expect(await fromPromise(Promise.resolve('done'))).toEqual(ok('done'));

    const rejected = await fromPromise(Promise.reject(new ConflictError('c')));
    expect(isErr(rejected) && rejected.error).toBeInstanceOf(ConflictError);
  });
});
