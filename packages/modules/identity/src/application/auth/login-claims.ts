import { AvatarUrlSchema, NameSchema, isSafeText } from '@orbit/contracts';
import type { ZodType } from 'zod';

import type { LoginClaims } from '../../domain/oidc-claims.js';
import { OidcExchangeError } from '../ports.js';

/** OIDC Core §5.1: `sub` ≤ 255 ASCII karakter — UTF-8 bayt olarak uygulanır (çok baytlı `sub` de sınırda kalır). */
const SUBJECT_MAX_BYTES = 255;
/** `issuer` URL üst sınırı. 2048 + 255 bayt `UNIQUE (issuer, subject)` btree satır sınırının (~2704 B) altında. */
const ISSUER_MAX_BYTES = 2048;

declare const normalized: unique symbol;
/** `normalizeLoginClaims`'ten geçmiş claim'ler; `finalizeLogin` yalnızca bunu kabul eder (tek normalize noktası). */
export type NormalizedLoginClaims = LoginClaims & { readonly [normalized]: true };

/**
 * IdP claim'leri dış girdidir (BL-44): `finalizeLogin`'e girmeden önce profil alanları HTTP ile aynı
 * sözleşmeye (`NameSchema`, `AvatarUrlSchema`) vurulur. Uymayan claim kullanıcıyı geri çevirmez, yalnızca
 * yok sayılır (`null`) — ad e-postanın yerel kısmına düşer, avatar yazılmaz/değişmez. Kırpma yok: 101
 * karakterlik ad ya da `javascript:` avatar "biraz düzeltilerek" saklanmaz. Tüm login yolları (OIDC
 * adaptörü, fake port, dev-login) tenant tx'i açılmadan bu tek noktadan geçer; tip (`NormalizedLoginClaims`) bunu zorlar.
 *
 * Kimlik anahtarı (`issuer`, `subject`) ise yok sayılamaz: sınır dışı → `OidcExchangeError` (BL-158, K-42).
 * Kırpılmış `sub` başka bir kimliğe çarpabilir; sınırsız değer `user_identities` UNIQUE index'inde 54000 → 500 olurdu.
 */
export function normalizeLoginClaims(claims: LoginClaims): NormalizedLoginClaims {
  assertClaimKey(claims.subject, SUBJECT_MAX_BYTES, 'subject');
  assertClaimKey(claims.issuer, ISSUER_MAX_BYTES, 'issuer');
  const result: LoginClaims = {
    ...claims,
    name: normalizeOptional(NameSchema, claims.name),
    avatarUrl: normalizeOptional(AvatarUrlSchema, claims.avatarUrl),
  };
  return result as NormalizedLoginClaims;
}

/**
 * Kimlik anahtarı `text` sütununa (UNIQUE (issuer, subject)) yazılır: uzunluk sınırı + NUL / kontrol karakteri / eşsiz
 * surrogate yok (A6a review D1 — NUL 22021 → 500; eşsiz surrogate postgres.js'te U+FFFD olur ve iki farklı `sub` aynı
 * satıra düşer).
 */
function assertClaimKey(value: string, maxBytes: number, claim: 'subject' | 'issuer'): void {
  const bytes = Buffer.byteLength(value, 'utf8');
  // değer mesaja yazılmaz (log: yalnızca sınıflandırma, BL-71)
  if (bytes === 0 || bytes > maxBytes) {
    throw new OidcExchangeError(`${claim} claim length out of range`);
  }
  if (!isSafeText(value)) {
    throw new OidcExchangeError(`${claim} claim contains invalid characters`);
  }
}

function normalizeOptional(schema: ZodType<string>, value: string | null): string | null {
  if (value === null) return null;
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : null;
}
