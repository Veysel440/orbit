import { type AppError, toAppError } from './errors.js';

/**
 * Beklenen (iş kuralı) hataları için `Result` tipi. Exception yalnızca beklenmeyen durumlar
 * için; "issue bulunamadı", "yetki yok", "version çakıştı" gibi sonuçlar değer olarak döner
 * ve route katmanı `unwrap()` ile AppError'a çevirir.
 */
export type Ok<T> = { readonly ok: true; readonly value: T };
export type Err<E> = { readonly ok: false; readonly error: E };
export type Result<T, E = AppError> = Ok<T> | Err<E>;

export function ok(): Ok<void>;
export function ok<T>(value: T): Ok<T>;
export function ok<T>(value?: T): Ok<T | undefined> {
  return { ok: true, value };
}

export function err<E>(error: E): Err<E> {
  return { ok: false, error };
}

export function isOk<T, E>(result: Result<T, E>): result is Ok<T> {
  return result.ok;
}

export function isErr<T, E>(result: Result<T, E>): result is Err<E> {
  return !result.ok;
}

export function map<T, U, E>(result: Result<T, E>, fn: (value: T) => U): Result<U, E> {
  return result.ok ? ok(fn(result.value)) : result;
}

export function mapErr<T, E, F>(result: Result<T, E>, fn: (error: E) => F): Result<T, F> {
  return result.ok ? result : err(fn(result.error));
}

/** Başarılıysa bir sonraki adımı çalıştırır (flatMap). */
export function andThen<T, U, E>(
  result: Result<T, E>,
  fn: (value: T) => Result<U, E>,
): Result<U, E> {
  return result.ok ? fn(result.value) : result;
}

/** Değeri döner; hata ise fırlatır (Error olmayan hata değerleri `InternalError`a sarılır). */
export function unwrap<T, E>(result: Result<T, E>): T {
  if (result.ok) return result.value;
  throw result.error instanceof Error ? result.error : toAppError(result.error);
}

export function unwrapOr<T, E>(result: Result<T, E>, fallback: T): T {
  return result.ok ? result.value : fallback;
}

/** Fırlatan bir fonksiyonu `Result`a çevirir; hata `toAppError` ile normalize edilir. */
export function fromThrowable<T>(fn: () => T): Result<T, AppError> {
  try {
    return ok(fn());
  } catch (error) {
    return err(toAppError(error));
  }
}

export async function fromPromise<T>(promise: Promise<T>): Promise<Result<T, AppError>> {
  try {
    return ok(await promise);
  } catch (error) {
    return err(toAppError(error));
  }
}

/** Tüm sonuçlar başarılıysa değer listesi; ilk hata görüldüğünde o hata. */
export function all<T, E>(results: readonly Result<T, E>[]): Result<T[], E> {
  const values: T[] = [];
  for (const result of results) {
    if (!result.ok) return result;
    values.push(result.value);
  }
  return ok(values);
}
