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
  | 'UNAVAILABLE'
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

/** 5xx serileştirmesinde mesaj yerine yazılan sabit (BL-20): iç hata metni hiçbir taşımaya sızmaz. */
export const INTERNAL_ERROR_MESSAGE = 'Internal error';

export abstract class AppError extends Error {
  abstract readonly code: ErrorCode;
  abstract readonly httpStatus: number;
  readonly details: unknown;

  constructor(message: string, options: AppErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = new.target.name;
    this.details = options.details;
  }

  /**
   * `message`/`details` sürece dışına (HTTP gövdesi, DLQ, WS) çıkabilir mi? 4xx evet (istemciye dönmesi
   * güvenli); 5xx hayır — sürücü metni, kısıt adı, bağlı değerler yalnızca `cause`'ta ve logda kalır (BL-20).
   * Sabit mesajlı 5xx sınıfları (`UnavailableError`) override eder.
   */
  get exposesMessage(): boolean {
    return this.httpStatus < 500;
  }

  toJSON(): SerializedAppError {
    if (!this.exposesMessage) return { code: this.code, message: INTERNAL_ERROR_MESSAGE };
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

/**
 * Kimlik doğrulanmış ama yetkisi yok (authz.can() false). CLI'da operatör guard reddi de (K-46 kuralı: operatöre
 * gösterilecek hata 4xx `AppError` olur — mesajı `describeError`'da görünür; düz `Error` maskelenir).
 */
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

/**
 * Girdi doğrulama veya iş kuralı ihlali; tüm hatalar tek seferde döner. CLI'da kullanım / yapılandırma hatası da
 * (K-46 kuralı — mesaj operatöre görünür).
 */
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

/**
 * `UnavailableError.details.reason`: `TIMEOUT` (tx geri alındı, her istek tekrar güvenli) · `RETRY` (deadlock 40P01 /
 * serialization 40001 — tx geri alındı, her istek tekrar güvenli; BL-190) · `CONNECTION` (sonuç belirsiz; yalnızca
 * idempotent tekrar).
 */
export type UnavailableReason = 'TIMEOUT' | 'RETRY' | 'CONNECTION';

const UNAVAILABLE_MESSAGES: Readonly<Record<UnavailableReason, string>> = {
  TIMEOUT: 'Request timed out; retry',
  RETRY: 'Concurrent change conflicted; retry',
  CONNECTION: 'Service temporarily unavailable',
};

/**
 * Geçici altyapı hatası (ADR-0005 E6): `statement_timeout` (SQLSTATE 57014), deadlock / serialization (40P01 / 40001,
 * BL-190) ya da DB bağlantı kopması → 503 +
 * `Retry-After`. Domain fırlatmaz; apps/api error-mapper altyapı hatasını buna çevirir (`retryAfterSeconds` başlık).
 */
export class UnavailableError extends AppError {
  readonly code = 'UNAVAILABLE' as const;
  readonly httpStatus = 503;
  readonly retryAfterSeconds: number;

  constructor(
    reason: UnavailableReason,
    options: AppErrorOptions & { retryAfterSeconds?: number } = {},
  ) {
    super(UNAVAILABLE_MESSAGES[reason], { ...options, details: options.details ?? { reason } });
    // geri alınmış tx (TIMEOUT/RETRY) hemen tekrar edilebilir; sonucu belirsiz bağlantı kopması biraz bekler
    this.retryAfterSeconds = options.retryAfterSeconds ?? (reason === 'CONNECTION' ? 2 : 1);
  }

  /** Mesaj ve `details.reason` sabit sözcük dağarcığı (sürücü metni yok) → 503 gövdesinde kalır. */
  override get exposesMessage(): boolean {
    return true;
  }
}

/** Beklenmeyen iç hata; mesajı istemciye sızdırılmaz (`toJSON` sabit mesaj döner). */
export class InternalError extends AppError {
  readonly code = 'INTERNAL' as const;
  readonly httpStatus = 500;

  constructor(message = INTERNAL_ERROR_MESSAGE, options?: AppErrorOptions) {
    super(message, options);
  }
}

export function isAppError(value: unknown): value is AppError {
  return value instanceof AppError;
}

/**
 * Bilinmeyen bir throw değerini AppError'a sarar (consumer/handler sınırlarında kullan). Ham değer yalnızca
 * `cause`'ta: sürücü metni (`Failed query … params: …`) `message`'a KOPYALANMAZ (BL-20) — log `err`
 * serializer'ı zinciri kendisi maskeler, taşıma katmanları `toJSON`/`describeError` kullanır.
 */
export function toAppError(value: unknown): AppError {
  if (isAppError(value)) return value;
  return new InternalError(INTERNAL_ERROR_MESSAGE, { cause: value });
}

const DESCRIBE_CHAIN_MAX = 8;

/**
 * Loga/DLQ'ya güvenle yazılabilir tek satırlık tanım (BL-20): `<CODE>` (+ `: <message>` yalnızca mesaj ifşa
 * edilebiliyorsa) ve `cause` zincirindeki sınıf adları + string `code`'lar (`SQLSTATE`, `ECONNRESET`…) — hiçbir
 * zaman mesaj metni ya da bağlı değer taşımaz. Ör. `INTERNAL (DrizzleQueryError ← PostgresError 57014)`.
 */
export function describeError(value: unknown): string {
  const app = toAppError(value);
  const head = app.exposesMessage ? `${app.code}: ${app.message}` : app.code;
  const chain: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown = app.cause;
  while (current instanceof Error && chain.length < DESCRIBE_CHAIN_MAX && !seen.has(current)) {
    seen.add(current);
    const code = (current as { code?: unknown }).code;
    const name = errorClassName(current);
    chain.push(typeof code === 'string' ? `${name} ${code}` : name);
    current = current.cause;
  }
  return chain.length > 0 ? `${head} (${chain.join(' ← ')})` : head;
}

function errorClassName(error: Error): string {
  const ctor = (error as { constructor?: unknown }).constructor;
  const ctorName = typeof ctor === 'function' ? ctor.name : '';
  return ctorName !== '' ? ctorName : error.name;
}
