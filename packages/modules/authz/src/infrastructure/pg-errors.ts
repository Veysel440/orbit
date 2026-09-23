import { ConflictError, ValidationError } from '@orbit/core';

/** SQLSTATE kodunu hata zincirinde (Error.cause) arar — postgres.js hataları `code` taşır. */
export function pgErrorCode(error: unknown): string | null {
  for (let current: unknown = error; current instanceof Error; current = current.cause) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return code;
  }
  return null;
}

export const PG = {
  uniqueViolation: '23505',
  foreignKeyViolation: '23503',
  checkViolation: '23514',
  programLimitExceeded: '54000',
  deadlockDetected: '40P01',
  serializationFailure: '40001',
} as const;

export interface PgErrorMapping {
  /** 23505 → ConflictError(message). */
  unique?: string;
  /** 23503 → ValidationError(message); `foreignKeyAsConflict` ile ConflictError (RESTRICT: kayıt kullanımda). */
  foreignKey?: string;
  foreignKeyAsConflict?: boolean;
}

/**
 * Repository yazımları için: benzersizlik → 409, FK → 422 (RESTRICT: 409), deadlock/serialization → 409 (istemci tekrar),
 * diğerleri olduğu gibi. Ön kontroller mesaj için, bu eşleme yarış durumu için (son savunma).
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
      if (mapping.foreignKeyAsConflict) {
        throw new ConflictError(mapping.foreignKey ?? 'Kayıt kullanımda', {
          cause: error,
          details: { reason: 'IN_USE' },
        });
      }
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
    if (code === PG.deadlockDetected || code === PG.serializationFailure) {
      throw new ConflictError('Eşzamanlı değişiklik; lütfen tekrar deneyin', {
        cause: error,
        details: { reason: 'RETRY' },
      });
    }
    throw error;
  }
}
