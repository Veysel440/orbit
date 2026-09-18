import { ValidationError, createCursorCodec } from '@orbit/core';
import { describe, expect, it } from 'vitest';

import {
  PAGE_LIMIT_DEFAULT,
  PAGE_LIMIT_MAX,
  PageQuery,
  cursorInvalidError,
  decodeCursorOrThrow,
  mapPage,
  pageOf,
} from '../../src/pagination.js';

const codec = createCursorCodec(new Uint8Array(32).fill(3));
const TENANT = '01920000-0000-7000-8000-000000000001';
const SCOPE = { tenantId: TENANT, sort: 'members:user_id:asc', parts: 1 };

describe('PageQuery (ADR-0007 §3)', () => {
  it('defaults limit to 50, coerces query strings, keeps cursor optional', () => {
    expect(PageQuery.parse({})).toEqual({ limit: PAGE_LIMIT_DEFAULT });
    expect(PageQuery.parse({ limit: '25', cursor: 'abc.def' })).toEqual({
      limit: 25,
      cursor: 'abc.def',
    });
    expect(PAGE_LIMIT_MAX).toBe(200);
    expect(PageQuery.parse({ limit: '200' }).limit).toBe(200);
  });

  it.each([
    ['limit 0', { limit: 0 }],
    ['limit 201', { limit: 201 }],
    ['limit abc', { limit: 'abc' }],
    ['limit 1.5', { limit: 1.5 }],
    ['cursor too long', { cursor: 'a'.repeat(1025) }],
    ['unknown field (strict)', { offset: 10 }],
    ['cursor not a string', { cursor: 5 }],
  ])('rejects %s', (_label, input) => {
    expect(PageQuery.safeParse(input).success).toBe(false);
  });

  it('stays strict when extended (mass assignment)', () => {
    const Extended = PageQuery.extend({ status: PageQuery.shape.cursor }).strict();
    expect(Extended.safeParse({ limit: 1, extra: true }).success).toBe(false);
    expect(Extended.safeParse({ limit: 1, status: 'x' }).success).toBe(true);
  });
});

describe('pageOf / mapPage', () => {
  const rows = [1, 2, 3, 4];
  const encode = (last: number) => `c${last}`;

  it('limit + 1 rows → trimmed page with nextCursor from the LAST kept row', () => {
    expect(pageOf(rows, 3, encode)).toEqual({ items: [1, 2, 3], nextCursor: 'c3' });
  });

  it('rows ≤ limit → last page (nextCursor null); empty → empty', () => {
    expect(pageOf(rows, 4, encode)).toEqual({ items: [1, 2, 3, 4], nextCursor: null });
    expect(pageOf(rows, 10, encode)).toEqual({ items: rows, nextCursor: null });
    expect(pageOf([], 10, encode)).toEqual({ items: [], nextCursor: null });
  });

  it('mapPage maps items, keeps the cursor', () => {
    expect(mapPage(pageOf(rows, 2, encode), (n) => n * 10)).toEqual({
      items: [10, 20],
      nextCursor: 'c2',
    });
  });
});

describe('decodeCursorOrThrow / cursorInvalidError (422 CURSOR_INVALID)', () => {
  it('undefined cursor → undefined; valid cursor → key', () => {
    expect(decodeCursorOrThrow(codec, undefined, SCOPE)).toBeUndefined();
    const cursor = codec.encode({ tenantId: TENANT, sort: SCOPE.sort, key: ['u1'] });
    expect(decodeCursorOrThrow(codec, cursor, SCOPE)).toEqual(['u1']);
  });

  it('invalid cursor → ValidationError 422 with details { reason, code, issues }', () => {
    let caught: unknown;
    try {
      decodeCursorOrThrow(codec, 'garbage', SCOPE);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ValidationError);
    const error = caught as ValidationError;
    expect(error.httpStatus).toBe(422);
    expect(error.code).toBe('VALIDATION');
    expect(error.details).toEqual({
      reason: 'CURSOR_INVALID',
      code: 'MALFORMED',
      issues: [{ path: 'cursor', message: expect.any(String), code: 'MALFORMED' }],
    });
    expect(error.issues).toHaveLength(1);
    expect(error.toJSON()).toMatchObject({
      code: 'VALIDATION',
      details: { reason: 'CURSOR_INVALID' },
    });
  });

  it('propagates the codec error code (tenant / sort mismatch)', () => {
    const cursor = codec.encode({ tenantId: TENANT, sort: SCOPE.sort, key: ['u1'] });
    expect(() => decodeCursorOrThrow(codec, cursor, { ...SCOPE, tenantId: 'other' })).toThrow(
      expect.objectContaining({ details: expect.objectContaining({ code: 'TENANT_MISMATCH' }) }),
    );
    expect(() => decodeCursorOrThrow(codec, cursor, { ...SCOPE, sort: 'groups:name:asc' })).toThrow(
      expect.objectContaining({ details: expect.objectContaining({ code: 'SORT_MISMATCH' }) }),
    );
    expect(cursorInvalidError({ code: 'VERSION', message: 'v' }).details).toMatchObject({
      code: 'VERSION',
    });
  });
});
