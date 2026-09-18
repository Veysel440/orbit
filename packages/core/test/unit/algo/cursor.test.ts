import { createHmac, randomBytes } from 'node:crypto';

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import {
  CURSOR_KEY_MAX_PARTS,
  CURSOR_KEY_PART_MAX_LENGTH,
  CURSOR_MAX_LENGTH,
  createCursorCodec,
  type CursorCodec,
  type CursorErrorCode,
  type CursorScope,
} from '../../../src/algo/cursor.js';

const KEY = new Uint8Array(32).fill(7);
const OTHER_KEY = new Uint8Array(32).fill(9);
const TENANT = '01920000-0000-7000-8000-000000000001';
const OTHER_TENANT = '01920000-0000-7000-8000-000000000002';
const SORT = 'groups:name:asc';

const codec = createCursorCodec(KEY);

function codeOf(
  codec: CursorCodec,
  cursor: string,
  scope: CursorScope = { tenantId: TENANT, sort: SORT },
) {
  const result = codec.decode(cursor, scope);
  return result.ok ? 'OK' : result.error.code;
}

/** Sunucunun imzalayacağı payload'ı elle üretir (sürüm/şekil senaryoları için). */
function signed(payload: unknown, key: Uint8Array = KEY): string {
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = createHmac('sha256', key).update(payloadB64, 'utf8').digest('base64url');
  return `${payloadB64}.${sig}`;
}

const partArb = fc.string({
  minLength: 0,
  maxLength: CURSOR_KEY_PART_MAX_LENGTH,
  unit: 'grapheme',
});
const keyArb = fc.array(partArb, { minLength: 1, maxLength: CURSOR_KEY_MAX_PARTS });
const idArb = fc.uuid();
const sortArb = fc.stringMatching(/^[a-z_]{1,20}:[a-z_]{1,20}:(asc|desc)$/);

describe('cursor codec — round-trip (fast-check)', () => {
  it('decode(encode(x)) = x for unicode keys, any tenant/sort; deterministic', () => {
    fc.assert(
      fc.property(idArb, sortArb, keyArb, (tenantId, sort, key) => {
        const cursor = codec.encode({ tenantId, sort, key });
        expect(cursor).toBe(codec.encode({ tenantId, sort, key }));
        expect(cursor.length).toBeLessThanOrEqual(CURSOR_MAX_LENGTH);
        expect(cursor).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/);
        const decoded = codec.decode(cursor, { tenantId, sort, parts: key.length });
        expect(decoded).toEqual({ ok: true, value: { key } });
      }),
      { numRuns: 300 },
    );
  });

  it('identity list keys (uuid, lower(name) ≤ 100 unicode chars) stay under CURSOR_MAX_LENGTH', () => {
    // NameSchema max 100 kod birimi; en kötü durum 3 bayt/karakter (BMP dışı çiftler 2 bayt/birim)
    const worst = String.fromCharCode(0xffff).repeat(100);
    const cursor = codec.encode({ tenantId: TENANT, sort: SORT, key: [worst, TENANT] });
    expect(cursor.length).toBeLessThanOrEqual(CURSOR_MAX_LENGTH);
    // JSON kaçışı en pahalı durum: kontrol karakteri U+0001 → `\u0001` (6 karakter) (NameSchema bunu reddeder; pay yine de var)
    const escaped = String.fromCharCode(1).repeat(100); // ham kontrol karakteri kaynakta durmasın
    const escapedCursor = codec.encode({ tenantId: TENANT, sort: SORT, key: [escaped, TENANT] });
    expect(escapedCursor.length).toBeLessThanOrEqual(CURSOR_MAX_LENGTH);
  });
});

describe('cursor codec — tampering and scope (ADR-0007 §2)', () => {
  const cursor = codec.encode({ tenantId: TENANT, sort: SORT, key: ['qa', TENANT] });
  const [payloadB64, sigB64] = cursor.split('.') as [string, string];

  it('any single-character change in payload or signature → BAD_SIGNATURE (property)', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: cursor.length - 1 }),
        fc.constantFrom(...'ABCXYZabcxyz019_-'),
        (index, replacement) => {
          fc.pre(cursor[index] !== replacement && cursor[index] !== '.');
          const tampered = cursor.slice(0, index) + replacement + cursor.slice(index + 1);
          expect(codeOf(codec, tampered)).toBe('BAD_SIGNATURE');
        },
      ),
      { numRuns: 200 },
    );
  });

  it.each<[string, string, CursorErrorCode]>([
    ['truncated signature', `${payloadB64}.${sigB64.slice(0, -1)}`, 'BAD_SIGNATURE'],
    [
      'signature of another cursor',
      `${payloadB64}.${codec.encode({ tenantId: TENANT, sort: SORT, key: ['qb', TENANT] }).split('.')[1]}`,
      'BAD_SIGNATURE',
    ],
    ['empty signature', `${payloadB64}.`, 'MALFORMED'],
    ['no dot', payloadB64, 'MALFORMED'],
    ['two dots', `${payloadB64}.${sigB64}.x`, 'MALFORMED'],
    ['leading dot', `.${sigB64}`, 'MALFORMED'],
    ['non-base64url chars', `${payloadB64}+/=.${sigB64}`, 'MALFORMED'],
    ['whitespace', ` ${cursor}`, 'MALFORMED'],
    ['empty string', '', 'MALFORMED'],
    ['legacy raw uuid cursor (M7-P2)', TENANT, 'MALFORMED'],
    ['too long', `${'a'.repeat(CURSOR_MAX_LENGTH)}.${sigB64}`, 'MALFORMED'],
  ])('%s → %s', (_label, value, expected) => {
    expect(codeOf(codec, value)).toBe(expected);
  });

  it('non-canonical signature encoding (same bytes, different padding bits) → BAD_SIGNATURE', () => {
    // 43 base64url karakteri 258 bit taşır; son karakterin alt 4 biti dolgudur. Aynı üst 2 bite sahip
    // başka bir karakter aynı 32 bayta çözülür — bayt karşılaştırması bunu kabul ederdi (property bulgusu).
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const last = sigB64[sigB64.length - 1]!;
    const group = Math.floor(alphabet.indexOf(last) / 16) * 16;
    const sibling = alphabet[group + ((alphabet.indexOf(last) - group + 1) % 16)]!;
    const nonCanonical = `${payloadB64}.${sigB64.slice(0, -1)}${sibling}`;
    expect(
      Buffer.from(nonCanonical.split('.')[1]!, 'base64url').equals(
        Buffer.from(sigB64, 'base64url'),
      ),
    ).toBe(true);
    expect(codeOf(codec, nonCanonical)).toBe('BAD_SIGNATURE');
  });

  it('other HMAC key → BAD_SIGNATURE; same key, other codec instance → OK', () => {
    expect(codeOf(createCursorCodec(OTHER_KEY), cursor)).toBe('BAD_SIGNATURE');
    expect(codeOf(createCursorCodec(new Uint8Array(KEY)), cursor)).toBe('OK');
  });

  it('valid signature but wrong scope → TENANT_MISMATCH / SORT_MISMATCH (tenant checked first)', () => {
    expect(codeOf(codec, cursor, { tenantId: OTHER_TENANT, sort: SORT })).toBe('TENANT_MISMATCH');
    expect(codeOf(codec, cursor, { tenantId: TENANT, sort: 'groups:name:desc' })).toBe(
      'SORT_MISMATCH',
    );
    expect(codeOf(codec, cursor, { tenantId: TENANT, sort: 'members:user_id:asc' })).toBe(
      'SORT_MISMATCH',
    );
    expect(codeOf(codec, cursor, { tenantId: OTHER_TENANT, sort: 'x:y:asc' })).toBe(
      'TENANT_MISMATCH',
    );
  });

  it('parts arity: matching → OK, mismatch → MALFORMED, unspecified → OK', () => {
    expect(codeOf(codec, cursor, { tenantId: TENANT, sort: SORT, parts: 2 })).toBe('OK');
    expect(codeOf(codec, cursor, { tenantId: TENANT, sort: SORT, parts: 1 })).toBe('MALFORMED');
    expect(codeOf(codec, cursor, { tenantId: TENANT, sort: SORT })).toBe('OK');
  });

  it('signed by the server but unsupported version → VERSION; malformed signed payloads → MALFORMED', () => {
    expect(codeOf(codec, signed({ v: 2, t: TENANT, s: SORT, k: ['a'] }))).toBe('VERSION');
    expect(codeOf(codec, signed({ v: 0, t: TENANT, s: SORT, k: ['a'] }))).toBe('VERSION');
    for (const payload of [
      { v: '1', t: TENANT, s: SORT, k: ['a'] },
      { v: 1, t: 1, s: SORT, k: ['a'] },
      { v: 1, t: TENANT, s: SORT, k: [] },
      { v: 1, t: TENANT, s: SORT, k: ['a', 'b', 'c', 'd'] },
      { v: 1, t: TENANT, s: SORT, k: [1] },
      { v: 1, t: TENANT, s: SORT, k: ['a'.repeat(CURSOR_KEY_PART_MAX_LENGTH + 1)] },
      { v: 1, t: TENANT, s: SORT, k: ['a'], extra: true },
      { v: 1, t: TENANT, s: SORT },
      ['a'],
      null,
      'str',
    ]) {
      expect(codeOf(codec, signed(payload)), JSON.stringify(payload)).toBe('MALFORMED');
    }
    const notJson = Buffer.from('{not json', 'utf8').toString('base64url');
    const sig = createHmac('sha256', KEY).update(notJson, 'utf8').digest('base64url');
    expect(codeOf(codec, `${notJson}.${sig}`)).toBe('MALFORMED');
  });

  it('signature check runs before payload parsing: unsigned garbage never reaches version/scope checks', () => {
    // v:2 ama imzasız → BAD_SIGNATURE (VERSION değil): payload'a imza doğrulanmadan bakılmaz
    const [p] = signed({ v: 2, t: OTHER_TENANT, s: 'x', k: ['a'] }, OTHER_KEY).split('.') as [
      string,
    ];
    expect(codeOf(codec, `${p}.${sigB64}`)).toBe('BAD_SIGNATURE');
  });
});

describe('cursor codec — input limits (programming errors throw, not Result)', () => {
  it('rejects short HMAC keys and non-Uint8Array keys', () => {
    expect(() => createCursorCodec(new Uint8Array(31))).toThrow(RangeError);
    expect(() => createCursorCodec('x'.repeat(32) as unknown as Uint8Array)).toThrow(RangeError);
    expect(() => createCursorCodec(randomBytes(32))).not.toThrow(); // Buffer bir Uint8Array'dir
  });

  it('encode validates tenantId, sort and key parts', () => {
    expect(() => codec.encode({ tenantId: '', sort: SORT, key: ['a'] })).toThrow(RangeError);
    expect(() => codec.encode({ tenantId: TENANT, sort: '', key: ['a'] })).toThrow(RangeError);
    expect(() => codec.encode({ tenantId: TENANT, sort: 's'.repeat(101), key: ['a'] })).toThrow(
      RangeError,
    );
    expect(() => codec.encode({ tenantId: TENANT, sort: SORT, key: [] })).toThrow(RangeError);
    expect(() => codec.encode({ tenantId: TENANT, sort: SORT, key: ['a', 'b', 'c', 'd'] })).toThrow(
      RangeError,
    );
    expect(() =>
      codec.encode({
        tenantId: TENANT,
        sort: SORT,
        key: ['a'.repeat(CURSOR_KEY_PART_MAX_LENGTH + 1)],
      }),
    ).toThrow(RangeError);
    expect(() =>
      codec.encode({ tenantId: TENANT, sort: SORT, key: [1 as unknown as string] }),
    ).toThrow(RangeError);
  });

  it('encode refuses a cursor that would exceed CURSOR_MAX_LENGTH', () => {
    // 3 × 200 karakter × 3 bayt (BMP üst sınır) → base64 > 1024
    const part = '￿'.repeat(CURSOR_KEY_PART_MAX_LENGTH);
    expect(() => codec.encode({ tenantId: TENANT, sort: SORT, key: [part, part, part] })).toThrow(
      RangeError,
    );
  });

  it('codec copies the key: mutating the caller array afterwards does not change signatures', () => {
    const mutable = new Uint8Array(32).fill(1);
    const c = createCursorCodec(mutable);
    const before = c.encode({ tenantId: TENANT, sort: SORT, key: ['a'] });
    mutable.fill(2);
    expect(c.encode({ tenantId: TENANT, sort: SORT, key: ['a'] })).toBe(before);
    expect(codeOf(c, before)).toBe('OK');
  });
});
