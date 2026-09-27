import { UnavailableError } from '@orbit/core';

/**
 * Altyapı hatası → `UnavailableError` (503) eşlemesi (ADR-0005 E6; db-specialist Adım 3). Saf: hata zincirini
 * (`Error.cause`) tarar, HTTP/log bilmez.
 *   - SQLSTATE `57014` (query_canceled = `statement_timeout`) → `TIMEOUT`: tx **geri alındı** (outbox aynı tx'te) → her istek
 *     tekrar güvenli, `Retry-After: 1`.
 *   - `40P01` (deadlock_detected) / `40001` (serialization_failure) → `RETRY` (BL-190): tx geri alındı → her istek tekrar
 *     güvenli, `Retry-After: 1`. **Tek eşleme noktası:** modül `translatePgErrors`'ları bu kodları sarmaz (ham hata
 *     rethrow); sarılı gelse de `cause` zinciri taranır. Sunucu tarafı otomatik tekrar yok (BG-49, M1).
 *   - `25P03` (idle_in_transaction_session_timeout), `57P01` (admin_shutdown) ve postgres.js bağlantı hataları
 *     (`CONNECTION_CLOSED` / `CONNECTION_ENDED` / `CONNECT_TIMEOUT` / `CONNECTION_DESTROYED`) → `CONNECTION`: COMMIT
 *     sırasında koptuysa sonuç belirsiz → yalnızca idempotent istek (GET/HEAD) tekrar edilmeli, `Retry-After: 2`.
 * Diğer hatalar `null` → error-mapper 500 (sızdırmadan) döner.
 * "Her istek tekrar güvenli" (TIMEOUT/RETRY) varsayımı: istek başına **en çok bir yazma tx'i** (bugün her handler tek
 * `db.tenant` yazma tx'i açar). İki ardışık yazma tx'i açan handler ilkini commit ettikten sonra 503 alırsa tekrar
 * güvenli değildir — böyle bir handler bu varsayımı bozar (BG-57).
 */
const TIMEOUT_CODES = new Set(['57014']);
const RETRY_CODES = new Set(['40P01', '40001']);
const CONNECTION_CODES = new Set([
  '25P03',
  '57P01',
  'CONNECTION_CLOSED',
  'CONNECTION_ENDED',
  'CONNECT_TIMEOUT',
  'CONNECTION_DESTROYED',
]);

/** `cause` zinciri üst sınırı — döngüsel zincir (a.cause = b, b.cause = a) olay döngüsünü kilitlemesin (`describeError` emsali). */
const CAUSE_CHAIN_MAX = 16;

function errorCodes(error: unknown): string[] {
  const codes: string[] = [];
  const seen = new Set<Error>();
  for (
    let current: unknown = error;
    current instanceof Error && !seen.has(current) && seen.size < CAUSE_CHAIN_MAX;
    current = current.cause
  ) {
    seen.add(current);
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string') codes.push(code);
  }
  return codes;
}

export function mapInfrastructureError(error: unknown): UnavailableError | null {
  const codes = errorCodes(error);
  if (codes.some((code) => TIMEOUT_CODES.has(code))) {
    return new UnavailableError('TIMEOUT', { cause: error });
  }
  if (codes.some((code) => RETRY_CODES.has(code))) {
    return new UnavailableError('RETRY', { cause: error });
  }
  if (codes.some((code) => CONNECTION_CODES.has(code))) {
    return new UnavailableError('CONNECTION', { cause: error });
  }
  return null;
}
