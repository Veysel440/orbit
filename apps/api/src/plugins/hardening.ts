import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import { RATE_LIMIT_HEADERS, REQUEST_ID_HEADER } from '@orbit/contracts';
import { CSRF_HEADER_NAME } from '@orbit/identity';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';

/**
 * HTTP sertleştirme (ADR-0005 ek karar E2/E3). Pipeline'da error-mapper'dan sonra, cookie/authenticate'ten
 * ÖNCE kayıtlıdır: preflight (OPTIONS) kimliksiz ve rate limit'siz erken yanıtlanır; başlıklar her yanıta
 * (404/4xx/5xx dahil) eklenir.
 */

export interface SecurityHeadersOptions {
  /** `Strict-Transport-Security` yalnızca TLS'li dağıtımda (`AUTH_COOKIE_SECURE=true`); aksi hâlde başlık yok. */
  hsts: boolean;
}

const HSTS_MAX_AGE_SECONDS = 365 * 24 * 60 * 60;

/**
 * JSON-API profili (E3): HTML üretilmediği için CSP `default-src 'none'`; gömülemez (`frame-ancestors 'none'`,
 * `X-Frame-Options: DENY`), sniff edilemez, referrer taşınmaz, kaynaklar yalnızca aynı site'a
 * (`Cross-Origin-Resource-Policy: same-site` — web ile API kardeş alt alan adlarında). Diğer helmet
 * varsayılanları (COOP, `Origin-Agent-Cluster`, `X-Download-Options`, `X-Permitted-Cross-Domain-Policies`,
 * `X-XSS-Protection: 0`, `X-Powered-By` kaldırma) zararsız, açık bırakıldı.
 */
async function securityHeadersPlugin(
  app: FastifyInstance,
  options: SecurityHeadersOptions,
): Promise<void> {
  await app.register(helmet, {
    global: true,
    contentSecurityPolicy: {
      useDefaults: false,
      directives: { 'default-src': ["'none'"], 'frame-ancestors': ["'none'"] },
    },
    crossOriginResourcePolicy: { policy: 'same-site' },
    referrerPolicy: { policy: 'no-referrer' },
    xFrameOptions: { action: 'deny' },
    xContentTypeOptions: true,
    xDnsPrefetchControl: { allow: false },
    strictTransportSecurity: options.hsts
      ? { maxAge: HSTS_MAX_AGE_SECONDS, includeSubDomains: true }
      : false,
  });
}

export const securityHeaders = fp(securityHeadersPlugin, { name: 'security-headers' });

export interface CorsOptions {
  /** Tam eşleşen origin allowlist'i (`CORS_ORIGINS`; varsayılan `WEB_URL`). Yansıtma (`origin: true`) yasak. */
  origins: readonly string[];
}

/** Tarayıcı sözleşmesi tek kaynaktan: CSRF başlığı identity'den, istek kimliği ve RateLimit-* contracts'tan. */
export const CORS_ALLOWED_HEADERS = ['content-type', 'authorization', CSRF_HEADER_NAME] as const;
export const CORS_EXPOSED_HEADERS = [
  REQUEST_ID_HEADER,
  ...Object.values(RATE_LIMIT_HEADERS),
] as const;
export const CORS_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
const CORS_MAX_AGE_SECONDS = 600;

/**
 * CORS allowlist (E2): listede olmayan origin → CORS başlıkları yok (istek yine işlenir; tarayıcı yanıtı
 * okuyamaz; tarayıcı dışı istemciler origin'siz çalışır). `credentials: true` (çerez), `Vary: Origin`.
 * Preflight: `@fastify/cors` `onRequest`'te 204 ile erken döner → authenticate/rate-limit görmez.
 */
async function corsAllowlistPlugin(app: FastifyInstance, options: CorsOptions): Promise<void> {
  const allowed = new Set(options.origins);
  await app.register(cors, {
    origin: (origin, callback) => {
      // origin'siz istek (curl, sunucu-sunucu) → CORS başlığı gerekmez; listede yoksa başlık yok
      callback(null, origin !== undefined && allowed.has(origin) ? origin : false);
    },
    credentials: true,
    methods: [...CORS_METHODS],
    allowedHeaders: [...CORS_ALLOWED_HEADERS],
    exposedHeaders: [...CORS_EXPOSED_HEADERS],
    maxAge: CORS_MAX_AGE_SECONDS,
    strictPreflight: true,
  });
}

export const corsAllowlist = fp(corsAllowlistPlugin, { name: 'cors-allowlist' });

/**
 * Kimlik/limit/tenant plugin'lerinin atladığı istekler: bilinmeyen route (404 handler kimlik istemez) ve
 * `OPTIONS`. `@fastify/cors` bir `OPTIONS *` catch-all route'u kaydeder: allowlist'teki origin'in preflight'ı
 * onRequest'te 204 ile biter; allowlist DIŞI ya da origin'siz `OPTIONS` ise hook zincirinden geçip
 * `callNotFound()`'a düşer — kimlik/limit/tenant istemeden **404** olmalı (401 değil; sözleşme
 * `hardening-headers.test.ts`'te sabit).
 */
export function isPreflightPassthrough(request: FastifyRequest): boolean {
  return request.is404 || request.method === 'OPTIONS';
}
