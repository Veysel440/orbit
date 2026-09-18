import {
  CURSOR_MAX_LENGTH,
  ValidationError,
  type CursorCodec,
  type CursorError,
  type CursorErrorCode,
  type CursorScope,
  type ValidationIssue,
} from '@orbit/core';
import { z } from 'zod';

/**
 * Liste uçlarının ortak sayfalama sözleşmesi (ADR-0007, katalog A7). Keyset: istemci yalnızca opak
 * `cursor` taşır; `nextCursor: null` son sayfadır. Toplam sayı yoktur (ayrı uç/tahmin).
 */
export const PAGE_LIMIT_DEFAULT = 50;
export const PAGE_LIMIT_MAX = 200;

export const PageQuery = z
  .object({
    cursor: z.string().max(CURSOR_MAX_LENGTH).optional(),
    limit: z.coerce.number().int().min(1).max(PAGE_LIMIT_MAX).default(PAGE_LIMIT_DEFAULT),
  })
  .strict();
/** Girdi tipi elle: `z.coerce` girdiyi `unknown` yapar; application imzaları sayı beklediğini söylesin (HTTP'de string coerce edilir). */
export interface PageQuery {
  cursor?: string;
  limit?: number;
}
export type ParsedPageQuery = z.output<typeof PageQuery>;

export interface Page<T> {
  items: T[];
  /** Sonraki sayfa cursor'ı; `null` = son sayfa. */
  nextCursor: string | null;
}

/** 422 `VALIDATION` gövdesindeki `details` (istemci `reason` ile ilk sayfadan başlar). */
export interface CursorInvalidDetails {
  reason: 'CURSOR_INVALID';
  code: CursorErrorCode;
  issues: ValidationIssue[];
}

/**
 * `limit + 1` satır çekilmiş bir sonucu sayfaya çevirir: fazlalık varsa kırpılır ve son satırdan
 * `nextCursor` üretilir. `rows.length ≤ limit` → son sayfa.
 */
export function pageOf<T>(
  rows: readonly T[],
  limit: number,
  encodeNext: (last: T) => string,
): Page<T> {
  const hasMore = rows.length > limit;
  const items = rows.slice(0, limit);
  const last = items[items.length - 1];
  return { items, nextCursor: hasMore && last !== undefined ? encodeNext(last) : null };
}

export function mapPage<T, U>(page: Page<T>, fn: (item: T) => U): Page<U> {
  return { items: page.items.map(fn), nextCursor: page.nextCursor };
}

export function cursorInvalidError(error: CursorError): ValidationError {
  const issues: ValidationIssue[] = [{ path: 'cursor', message: error.message, code: error.code }];
  const details: CursorInvalidDetails = { reason: 'CURSOR_INVALID', code: error.code, issues };
  return new ValidationError('Cursor geçersiz', issues, { details });
}

/**
 * Application katmanı için köprü (`parseOrThrow` emsali): cursor yoksa `undefined`; varsa çözer, geçersizse
 * 422 (`details.reason = CURSOR_INVALID`, `details.code` = `CursorErrorCode`).
 */
export function decodeCursorOrThrow(
  codec: CursorCodec,
  cursor: string | undefined,
  scope: CursorScope,
): readonly string[] | undefined {
  if (cursor === undefined) return undefined;
  const result = codec.decode(cursor, scope);
  if (!result.ok) throw cursorInvalidError(result.error);
  return result.value.key;
}
