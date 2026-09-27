/**
 * HTTP kesişen sözleşmeler (M7-P4, ADR-0006 §3-§4). Route tanımı `config.rateLimit` ile grubunu etiketler;
 * etiket yoksa apps/api plugin'i metottan türetir (GET/HEAD → read, diğer → write, public `/auth/*` → auth).
 * `false` = limitsiz (yalnızca `/health`). 429 gövdesinin `details` şekli istemciler (apps/web) için buradadır.
 */
export const RATE_LIMIT_GROUPS = ['auth', 'read', 'write', 'admin'] as const;
export type RateLimitGroup = (typeof RATE_LIMIT_GROUPS)[number];

/** Route `config.rateLimit` değeri. */
export type RateLimitRouteConfig = RateLimitGroup | false;

/** Karara damgasını vuran anahtar: aktör (userId), tenant toplamı, kimliksiz istekte IP. */
export const RATE_LIMIT_SCOPES = ['actor', 'tenant', 'ip'] as const;
export type RateLimitScope = (typeof RATE_LIMIT_SCOPES)[number];

/** Her yanıtta taşınan istek kimliği başlığı (uuidv7); CORS `exposedHeaders` ve web istemcisi aynı adı okur. */
export const REQUEST_ID_HEADER = 'x-request-id';

/**
 * Oturuma bağlı CSRF token başlığı (ADR-0005 E1): çerezli mutasyon istekleri `GET /me` / dev-login yanıtındaki
 * `csrfToken`'ı bu başlıkla geri gönderir. Tel biçimi sözleşmesi — web istemcisi identity paketini çekmeden okur.
 */
export const CSRF_HEADER_NAME = 'x-csrf-token';

/**
 * İstek gövdesi üst sınırı (BL-140): global 256 KiB — tek varlık girdilerinin en büyüğü (tek grant, 16 KiB koşul) ≈ 16 KiB.
 * Toplu uçlar (`PUT …/grants`, `PUT …/roles/:roleId/actors`, `PUT /groups/:id/members`) route düzeyinde
 * `BULK_BODY_LIMIT_BYTES`: meşru en büyük kompakt gövdeleri 396 124 / 305 012 / 390 013 B (a5.md hesabı; contracts
 * `body-limits.test.ts` sabitlerden üretir — `MAX_*` ya da koşul bütçesi büyürse kırmızı olur). Girintili JSON sığmayabilir.
 */
export const BODY_LIMIT_BYTES = 256 * 1024;
export const BULK_BODY_LIMIT_BYTES = 512 * 1024;

/** 413 gövdesinin `code`'u (K-34; `details` = `PayloadTooLargeDetails`). */
export const PAYLOAD_TOO_LARGE = 'PAYLOAD_TOO_LARGE';

/** 413 `details`: route'un fiili gövde sınırı (bayt) — istemci gövdeyi bu sınıra göre böler. */
export interface PayloadTooLargeDetails {
  limitBytes: number;
}

/** `Retry-After` (saniye): 429 (rate limit) ve 503 (`UNAVAILABLE`) yanıtlarında. */
export const RETRY_AFTER_HEADER = 'retry-after';

/** 429/RateLimit başlık adları (IETF draft `RateLimit-*`; küçük harf — HTTP başlıkları harf duyarsız). */
export const RATE_LIMIT_HEADERS = {
  limit: 'ratelimit-limit',
  remaining: 'ratelimit-remaining',
  reset: 'ratelimit-reset',
  policy: 'ratelimit-policy',
  retryAfter: RETRY_AFTER_HEADER,
} as const;

/** `RateLimitedError.details` — 429 gövdesi (`Retry-After` başlığı saniye, burada ms). */
export interface RateLimitedDetails {
  group: RateLimitGroup;
  scope: RateLimitScope;
  retryAfterMs: number;
  /** Redis erişilemez ve grup fail-closed (auth) → limiter yokken red. */
  reason?: 'LIMITER_UNAVAILABLE';
}
