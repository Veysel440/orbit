import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Oturuma bağlı CSRF token'ı (ADR-0005 ek karar E1): `base64url(HMAC-SHA256(csrfKey, sessionId))`.
 * Sunucu durumu yok — oturum başına sabit, oturum değişince (login/rotasyon) değişir, DB'de saklanmaz.
 * Teslim: `GET /me` (`csrfToken`, yalnızca oturum) ve `POST /auth/dev/login` yanıtı. Ek çerez yok.
 * Saf: I/O yok; anahtar composition root'tan `HKDF(AUTH_SECRET, 'orbit-csrf-v1')` ile gelir.
 * Başlık adı tel biçimi sözleşmesidir → `@orbit/contracts` `CSRF_HEADER_NAME` (identity index'i yeniden dışa açar).
 */
const CSRF_KEY_MIN_BYTES = 32;
/** Token base64url(32 bayt) = 43 karakter; üst sınır keyfî uzunlukta başlığı hash'lememek için (uzunluk sır değil, erken çıkış sızdırmaz). */
const CSRF_TOKEN_MAX_LENGTH = 128;

export function assertCsrfKey(key: Uint8Array): void {
  if (!(key instanceof Uint8Array) || key.byteLength < CSRF_KEY_MIN_BYTES) {
    throw new RangeError(`csrf: anahtar en az ${CSRF_KEY_MIN_BYTES} bayt olmalı`);
  }
}

export function csrfTokenFor(key: Uint8Array, sessionId: string): string {
  return createHmac('sha256', key).update(sessionId, 'utf8').digest('base64url');
}

/**
 * Sabit zamanlı karşılaştırma: iki taraf SHA-256'dan geçirilir (uzunluk farkı erken çıkış/istisna
 * üretmez); kanonik base64url metni karşılaştırılır. `presented` yoksa/boşsa `false`.
 */
export function csrfTokenMatches(
  key: Uint8Array,
  sessionId: string,
  presented: string | undefined,
): boolean {
  if (
    typeof presented !== 'string' ||
    presented.length === 0 ||
    presented.length > CSRF_TOKEN_MAX_LENGTH
  ) {
    return false;
  }
  const expected = createHash('sha256').update(csrfTokenFor(key, sessionId), 'utf8').digest();
  const given = createHash('sha256').update(presented, 'utf8').digest();
  return timingSafeEqual(expected, given);
}
