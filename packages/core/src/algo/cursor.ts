import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

import { err, ok, type Result } from '../result.js';

/**
 * Keyset pagination cursor codec (ADR-0007, katalog A7).
 *
 * Cursor = `base64url(payload) . base64url(HMAC-SHA256(key, base64url(payload)))`
 *   payload = { v: 1, t: <tenantId>, s: "<liste/sıralama kimliği>", k: [<string>, …] }
 *
 * Saf: I/O yok, saat yok, rastgelelik yok — aynı girdi aynı cursor'ı üretir (deterministik HMAC).
 * Cursor **yetki taşımaz**, yalnızca "nereden devam" bilgisidir; `t` ve `s` yanlış listede/tenant'ta
 * kullanımı erken ve gürültülü yakalamak içindir (tenant sınırı her istekte RLS + authz ile kurulur).
 *
 * Çözümde sıra: uzunluk/biçim → imza (sabit zamanlı) → JSON şekli → sürüm → tenant → sıralama → anahtar arity.
 * İmza doğrulanmadan payload'a güvenilmez; imzası doğru bir cursor'da yalnızca sürüm/tenant/sıralama
 * uyuşmazlığı kalır (kurcalama → her zaman `BAD_SIGNATURE`).
 */

export const CURSOR_VERSION = 1;
/** Tüm cursor metni (URL query değeri) için üst sınır; `PageQuery.cursor` aynı sınırı kullanır. */
export const CURSOR_MAX_LENGTH = 1024;
/** `k` eleman sayısı: `(sortCol, id)` ve en çok bir ek sütun. */
export const CURSOR_KEY_MAX_PARTS = 3;
/** `k` elemanı (JS string uzunluğu, kod birimi). */
export const CURSOR_KEY_PART_MAX_LENGTH = 200;
const SORT_MAX_LENGTH = 100;
const HMAC_KEY_MIN_BYTES = 32;
const B64URL_RE = /^[A-Za-z0-9_-]+$/;

export const CURSOR_ERROR_CODES = [
  'MALFORMED',
  'BAD_SIGNATURE',
  'VERSION',
  'TENANT_MISMATCH',
  'SORT_MISMATCH',
] as const;
export type CursorErrorCode = (typeof CURSOR_ERROR_CODES)[number];

export interface CursorError {
  readonly code: CursorErrorCode;
  readonly message: string;
}

/** Cursor'ın ait olması gereken bağlam: istek tenant'ı + listenin sıralama kimliği (ör. `groups:name:asc`). */
export interface CursorScope {
  readonly tenantId: string;
  readonly sort: string;
  /** Beklenen `k` eleman sayısı; verilirse uyuşmazlık `MALFORMED` (sunucu üretti → yalnızca hata/sürüm kayması). */
  readonly parts?: number;
}

export interface CursorInput {
  readonly tenantId: string;
  readonly sort: string;
  /** Sıralama anahtarı: `(sortCol, id)` değerleri metin olarak (ISO tarih, uuid, `lower(name)`, rank). */
  readonly key: readonly string[];
}

export interface DecodedCursor {
  readonly key: readonly string[];
}

export interface CursorCodec {
  /** Geçersiz girdi programlama hatasıdır (`RangeError`); istemci girdisi değil, sunucu satırıdır. */
  encode(input: CursorInput): string;
  decode(cursor: string, scope: CursorScope): Result<DecodedCursor, CursorError>;
}

interface Payload {
  v: number;
  t: string;
  s: string;
  k: string[];
}

function fail(code: CursorErrorCode, message: string): Result<never, CursorError> {
  return err({ code, message });
}

function assertKeyParts(key: readonly string[]): void {
  if (key.length < 1 || key.length > CURSOR_KEY_MAX_PARTS) {
    throw new RangeError(`cursor: key 1..${CURSOR_KEY_MAX_PARTS} eleman olmalı (${key.length})`);
  }
  for (const part of key) {
    if (typeof part !== 'string' || part.length > CURSOR_KEY_PART_MAX_LENGTH) {
      throw new RangeError(
        `cursor: key elemanı string ve ≤ ${CURSOR_KEY_PART_MAX_LENGTH} karakter olmalı`,
      );
    }
  }
}

function isValidKeyParts(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length >= 1 &&
    value.length <= CURSOR_KEY_MAX_PARTS &&
    value.every((part) => typeof part === 'string' && part.length <= CURSOR_KEY_PART_MAX_LENGTH)
  );
}

/** Tam olarak `v,t,s,k` alanları; fazladan alan yok. Tip denetimi yalnızca şekil için (sürüm ayrı kod). */
function parsePayload(json: string): Payload | null {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (
    keys.length !== 4 ||
    !('v' in record) ||
    !('t' in record) ||
    !('s' in record) ||
    !('k' in record)
  ) {
    return null;
  }
  const { v, t, s, k } = record;
  if (
    typeof v !== 'number' ||
    typeof t !== 'string' ||
    typeof s !== 'string' ||
    !isValidKeyParts(k)
  ) {
    return null;
  }
  return { v, t, s, k };
}

/** İmza: HMAC-SHA256(key, payloadB64) — kanonik base64url metni (43 karakter). */
function sign(key: Uint8Array, payloadB64: string): string {
  return createHmac('sha256', key).update(payloadB64, 'utf8').digest('base64url');
}

/**
 * Sabit zamanlı imza karşılaştırması — kanonik base64url **metni** üzerinden: base64url'nin son
 * karakterindeki dolgu bitleri (43 × 6 = 258 > 256) baytlara çözüp karşılaştırınca kanonik olmayan
 * kodlamaları da kabul ederdi (sahtecilik değil, ama "tek karakter değişimi → BAD_SIGNATURE" garantisi
 * bozulur). `timingSafeEqual` farklı uzunlukta fırlatır; iki taraf önce SHA-256'dan geçirilir ki
 * uzunluk farkı erken çıkış/istisna üretmesin (uzunluk zaten kamusal bilgidir).
 */
function signatureMatches(key: Uint8Array, payloadB64: string, sigB64: string): boolean {
  const expected = createHash('sha256').update(sign(key, payloadB64), 'utf8').digest();
  const provided = createHash('sha256').update(sigB64, 'utf8').digest();
  return timingSafeEqual(expected, provided);
}

export function createCursorCodec(key: Uint8Array): CursorCodec {
  if (!(key instanceof Uint8Array) || key.byteLength < HMAC_KEY_MIN_BYTES) {
    throw new RangeError(`cursor: HMAC anahtarı en az ${HMAC_KEY_MIN_BYTES} bayt olmalı`);
  }
  const hmacKey = new Uint8Array(key); // çağıranın dizisini sonradan değiştirmesi codec'i etkilemesin

  return {
    encode(input) {
      if (typeof input.tenantId !== 'string' || input.tenantId.length === 0) {
        throw new RangeError('cursor: tenantId boş olamaz');
      }
      if (
        typeof input.sort !== 'string' ||
        input.sort.length === 0 ||
        input.sort.length > SORT_MAX_LENGTH
      ) {
        throw new RangeError(`cursor: sort 1..${SORT_MAX_LENGTH} karakter olmalı`);
      }
      assertKeyParts(input.key);
      const payload: Payload = {
        v: CURSOR_VERSION,
        t: input.tenantId,
        s: input.sort,
        k: [...input.key],
      };
      const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
      const cursor = `${payloadB64}.${sign(hmacKey, payloadB64)}`;
      if (cursor.length > CURSOR_MAX_LENGTH) {
        throw new RangeError(`cursor: ${CURSOR_MAX_LENGTH} karakteri aşıyor (${cursor.length})`);
      }
      return cursor;
    },

    decode(cursor, scope) {
      if (typeof cursor !== 'string' || cursor.length === 0 || cursor.length > CURSOR_MAX_LENGTH) {
        return fail('MALFORMED', `cursor 1..${CURSOR_MAX_LENGTH} karakter olmalı`);
      }
      const dot = cursor.indexOf('.');
      if (dot <= 0 || dot === cursor.length - 1 || cursor.indexOf('.', dot + 1) !== -1) {
        return fail('MALFORMED', 'cursor biçimi: <payload>.<imza>');
      }
      const payloadB64 = cursor.slice(0, dot);
      const sigB64 = cursor.slice(dot + 1);
      if (!B64URL_RE.test(payloadB64) || !B64URL_RE.test(sigB64)) {
        return fail('MALFORMED', 'cursor base64url değil');
      }
      if (!signatureMatches(hmacKey, payloadB64, sigB64)) {
        return fail('BAD_SIGNATURE', 'cursor imzası geçersiz');
      }
      const payload = parsePayload(Buffer.from(payloadB64, 'base64url').toString('utf8'));
      if (!payload) return fail('MALFORMED', 'cursor içeriği çözümlenemedi');
      if (payload.v !== CURSOR_VERSION) {
        return fail(
          'VERSION',
          `cursor sürümü ${payload.v} desteklenmiyor (beklenen ${CURSOR_VERSION})`,
        );
      }
      if (payload.t !== scope.tenantId)
        return fail('TENANT_MISMATCH', 'cursor başka bir tenanta ait');
      // mesaj sabit: imzalı da olsa payload değeri yankılanmaz (teşhis için `code` yeter)
      if (payload.s !== scope.sort) return fail('SORT_MISMATCH', 'cursor başka bir listeye ait');
      if (scope.parts !== undefined && payload.k.length !== scope.parts) {
        return fail(
          'MALFORMED',
          `cursor anahtarı ${scope.parts} eleman olmalı (${payload.k.length})`,
        );
      }
      return ok({ key: payload.k });
    },
  };
}
