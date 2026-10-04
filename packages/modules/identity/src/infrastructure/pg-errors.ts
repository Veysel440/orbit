import { ConflictError, NotFoundError, ValidationError } from '@orbit/core';

/** `cause` zinciri üst sınırı — döngüsel zincir olay döngüsünü kilitlemesin. */
const CAUSE_CHAIN_MAX = 16;

/** SQLSTATE kodunu hata zincirinde (Error.cause) arar — postgres.js hataları `code` taşır. Döngü korumalı. */
export function pgErrorCode(error: unknown): string | null {
  const seen = new Set<Error>();
  for (
    let current: unknown = error;
    current instanceof Error && !seen.has(current) && seen.size < CAUSE_CHAIN_MAX;
    current = current.cause
  ) {
    seen.add(current);
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return code;
  }
  return null;
}

/** İhlal edilen kısıtın adı (postgres.js `constraint_name`), zincirde ilk bulunan; yoksa null. */
export function pgConstraintName(error: unknown): string | null {
  const seen = new Set<Error>();
  for (
    let current: unknown = error;
    current instanceof Error && !seen.has(current) && seen.size < CAUSE_CHAIN_MAX;
    current = current.cause
  ) {
    seen.add(current);
    const name = (current as { constraint_name?: unknown }).constraint_name;
    if (typeof name === 'string') return name;
  }
  return null;
}

export const PG = {
  uniqueViolation: '23505',
  foreignKeyViolation: '23503',
  checkViolation: '23514',
  programLimitExceeded: '54000',
} as const;

export interface PgErrorMapping {
  /** 23505 → ConflictError(message). */
  unique?: string;
  /** 23503 → ValidationError(message). */
  foreignKey?: string;
  /** 23503 bu kısıt adlarından biriyse → NotFoundError(message) (ebeveyni silinmiş kaynak, ör. grup → 404). */
  foreignKeyNotFound?: Readonly<Record<string, string>>;
}

/**
 * Repository yazımları için: benzersizlik → 409, FK → 422, diğerleri (deadlock/serialization
 * dahil — apps/api 503 `RETRY`'a eşler) olduğu gibi. Ön kontroller mesaj için, bu eşleme yarış durumu için (son savunma).
 */
export async function translatePgErrors<T>(
  fn: () => Promise<T>,
  mapping: PgErrorMapping = {},
): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    const code = pgErrorCode(error);
    if (code === PG.uniqueViolation) {
      throw new ConflictError(mapping.unique ?? 'Kayıt zaten var', { cause: error });
    }
    if (code === PG.foreignKeyViolation) {
      const notFound = mapping.foreignKeyNotFound?.[pgConstraintName(error) ?? ''];
      if (notFound !== undefined) throw new NotFoundError(notFound, { cause: error });
      throw new ValidationError(mapping.foreignKey ?? 'İlişkili kayıt bulunamadı', [], {
        cause: error,
      });
    }
    // 54000 (program_limit_exceeded): girdi bir DB sınırını aşıyor (ör. btree index girdisi) — sunucu hatası
    // değil, girdi hatası; sürücü metni istemciye sızmasın diye sabit mesaj (BL-03).
    if (code === PG.programLimitExceeded) {
      throw new ValidationError('Girdi bu işlem için fazla büyük', [], { cause: error });
    }
    // 23514 (check_violation): DB kısıtı reddetti (ör. koşul boyutu son hattı, BL-168). Kısıt adı GÖVDEYE yazılmaz.
    if (code === PG.checkViolation) {
      throw new ValidationError('Girdi bu işlem için geçersiz', [], { cause: error });
    }
    // 40P01 / 40001 (deadlock / serialization) BİLEREK sarılmaz: ham hata → apps/api `mapInfrastructureError` →
    // 503 `RETRY` (BL-190, tek eşleme noktası); worker consumer'ı her hatayı yeniden dener
    throw error;
  }
}
