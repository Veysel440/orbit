import { UnavailableError } from '@orbit/core';

/**
 * Altyapı hatası → `UnavailableError` (503) eşlemesi (ADR-0005 E6; db-specialist Adım 3). Saf: hata zincirini
 * (`Error.cause`) tarar, HTTP/log bilmez.
 *   - SQLSTATE `57014` (query_canceled = `statement_timeout`) → `TIMEOUT`: tx **geri alındı** (outbox aynı tx'te) → her istek
 *     tekrar güvenli, `Retry-After: 1`.
 *   - `25P03` (idle_in_transaction_session_timeout), `57P01` (admin_shutdown) ve postgres.js bağlantı hataları
 *     (`CONNECTION_CLOSED` / `CONNECTION_ENDED` / `CONNECT_TIMEOUT` / `CONNECTION_DESTROYED`) → `CONNECTION`: COMMIT
 *     sırasında koptuysa sonuç belirsiz → yalnızca idempotent istek (GET/HEAD) tekrar edilmeli, `Retry-After: 2`.
 * Diğer hatalar `null` → error-mapper 500 (sızdırmadan) döner.
 */
const TIMEOUT_CODES = new Set(['57014']);
const CONNECTION_CODES = new Set([
  '25P03',
  '57P01',
  'CONNECTION_CLOSED',
  'CONNECTION_ENDED',
  'CONNECT_TIMEOUT',
  'CONNECTION_DESTROYED',
]);

function errorCodes(error: unknown): string[] {
  const codes: string[] = [];
  for (let current: unknown = error; current instanceof Error; current = current.cause) {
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
  if (codes.some((code) => CONNECTION_CODES.has(code))) {
    return new UnavailableError('CONNECTION', { cause: error });
  }
  return null;
}
