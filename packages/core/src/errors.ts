/**
 * Uygulama geneli hata hiyerarşisi.
 *
 * Domain/application katmanı yalnızca bu sınıfları fırlatır; HTTP eşlemesi
 * `apps/api/src/plugins/error-mapper.ts` içinde `httpStatus` üzerinden yapılır.
 * Domain katmanı HTTP bilmez; `httpStatus` yalnızca bir taşıma ipucudur.
 */

export type ErrorCode =
  | 'NOT_FOUND'
  | 'FORBIDDEN'
  | 'UNAUTHORIZED'
  | 'VALIDATION'
  | 'CONFLICT'
  | 'RATE_LIMITED'
  | 'INTERNAL';

export interface AppErrorOptions {
  /** Orijinal hata (Error.cause). */
  cause?: unknown;
  /** İstemciye dönmesi güvenli, yapılandırılmış ek bilgi. */
  details?: unknown;
}

export interface SerializedAppError {
  code: ErrorCode;
  message: string;
  details?: unknown;
}

export abstract class AppError extends Error {
  abstract readonly code: ErrorCode;
  abstract readonly httpStatus: number;
  readonly details: unknown;

  constructor(message: string, options: AppErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = new.target.name;
    this.details = options.details;
  }

  toJSON(): SerializedAppError {
    const out: SerializedAppError = { code: this.code, message: this.message };
    if (this.details !== undefined) out.details = this.details;
    return out;
  }
}

/** Kaynak yok ya da bu tenant/aktör için görünmez (varlık sızdırmamak için 404). */
export class NotFoundError extends AppError {
  readonly code = 'NOT_FOUND' as const;
  readonly httpStatus = 404;

  constructor(message = 'Resource not found', options?: AppErrorOptions) {
    super(message, options);
  }
}

/** Kimlik doğrulanmamış. */
export class UnauthorizedError extends AppError {
  readonly code = 'UNAUTHORIZED' as const;
  readonly httpStatus = 401;

  constructor(message = 'Authentication required', options?: AppErrorOptions) {
    super(message, options);
  }
}

/** Kimlik doğrulanmış ama yetkisi yok (authz.can() false). */
export class ForbiddenError extends AppError {
  readonly code = 'FORBIDDEN' as const;
  readonly httpStatus = 403;

  constructor(message = 'Forbidden', options?: AppErrorOptions) {
    super(message, options);
  }
}

export interface ValidationIssue {
  /** Alan yolu, ör. `fields.story_points` veya `[]` kök. */
  path: string;
  message: string;
  code?: string;
}

/** Girdi doğrulama veya iş kuralı ihlali; tüm hatalar tek seferde döner. */
export class ValidationError extends AppError {
  readonly code = 'VALIDATION' as const;
  readonly httpStatus = 422;
  readonly issues: readonly ValidationIssue[];

  constructor(
    message = 'Validation failed',
    issues: readonly ValidationIssue[] = [],
    options?: AppErrorOptions,
  ) {
    super(message, { ...options, details: options?.details ?? { issues } });
    this.issues = issues;
  }
}

/** Optimistic lock çakışması (`issues.version`) veya benzersizlik ihlali. */
export class ConflictError extends AppError {
  readonly code = 'CONFLICT' as const;
  readonly httpStatus = 409;

  constructor(message = 'Conflict', options?: AppErrorOptions) {
    super(message, options);
  }
}

/**
 * Rate limit aşıldı (ADR-0006). `details: { group, scope, retryAfterMs }`; HTTP katmanı `Retry-After`
 * ve `RateLimit-*` başlıklarını ayrıca yazar (error-mapper yalnızca gövdeyi üretir).
 */
export class RateLimitedError extends AppError {
  readonly code = 'RATE_LIMITED' as const;
  readonly httpStatus = 429;

  constructor(message = 'Too many requests', options?: AppErrorOptions) {
    super(message, options);
  }
}

/** Beklenmeyen iç hata; mesajı istemciye sızdırılmaz. */
export class InternalError extends AppError {
  readonly code = 'INTERNAL' as const;
  readonly httpStatus = 500;

  constructor(message = 'Internal error', options?: AppErrorOptions) {
    super(message, options);
  }
}

export function isAppError(value: unknown): value is AppError {
  return value instanceof AppError;
}

/** Bilinmeyen bir throw değerini AppError'a sarar (consumer/handler sınırlarında kullan). */
export function toAppError(value: unknown): AppError {
  if (isAppError(value)) return value;
  if (value instanceof Error) return new InternalError(value.message, { cause: value });
  return new InternalError(typeof value === 'string' ? value : 'Unknown error', { cause: value });
}
