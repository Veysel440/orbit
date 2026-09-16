import { isOk, loadDotEnv } from '@orbit/core';
import { APP_DATABASE_URL_MESSAGE, isAppDatabaseUrl } from '@orbit/db';
import { z } from 'zod';

import {
  DEFAULT_RATE_LIMIT_POLICY,
  parseGroupLimit,
  type GroupLimit,
} from './rate-limit/policy.js';

const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;

const bool = (defaultValue: 'true' | 'false') =>
  z
    .enum(['true', 'false'])
    .default(defaultValue)
    .transform((v) => v === 'true');

/** Rate limit grubu: `<dk başına>:<burst>` (ADR-0006 §3); varsayılan `DEFAULT_RATE_LIMIT_POLICY`'den (tek kaynak). */
const limitSpec = (fallback: GroupLimit) =>
  z
    .string()
    .default(`${fallback.perMinute}:${fallback.burst}`)
    .transform((value, ctx): GroupLimit => {
      const parsed = parseGroupLimit(value);
      if (isOk(parsed)) return parsed.value;
      ctx.addIssue({ code: 'custom', message: parsed.error });
      return z.NEVER;
    });

/**
 * API ortam şeması. Bilinçli olarak migrator DSN alanı (`*_MIGRATOR`) YOKTUR ve olmayacaktır:
 * uygulama yalnızca RLS'e tabi orbit_app rolüyle bağlanır (ADR-0002). Migrator/superuser adı taşıyan
 * bir DATABASE_URL boot'ta reddedilir; `db.tenant()` ayrıca gerçek rol niteliklerini denetler.
 *
 * Kimlik (M7-P2, ADR-0005): AUTH_* çerez/akış sırrı, OIDC_* sağlayıcı, AUTH_DEV_LOGIN yalnızca prod dışı.
 */
/** Ham şema (anahtar listesi/testler için); doğrulama+türetme `apiEnvSchema`'da. */
export const apiEnvObject = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(LOG_LEVELS).default('info'),
  API_HOST: z.string().min(1).default('0.0.0.0'),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  /** Reverse proxy arkasında `X-Forwarded-*` güveni (Fastify trustProxy): `true` | `false` | ip/cidr listesi. */
  TRUST_PROXY: z.string().default('false'),
  DATABASE_URL: z.url().refine(isAppDatabaseUrl, { message: APP_DATABASE_URL_MESSAGE }),
  /** authz etkin izin cache'i (L2) — M7-P3 ile zorunlu; istemci fail-fast (server.ts), Redis düşerse DB fallback. */
  REDIS_URL: z.url(),
  /** authz cache istemcisi komut zaman aşımı (fail-fast); ağdaki Redis'te ~100 ms önerilir. */
  REDIS_COMMAND_TIMEOUT_MS: z.coerce.number().int().min(10).max(5000).default(50),

  // --- rate limit (M7-P4, ADR-0006) — GCRA; Redis paylaşılan durum, kesintide instance-yerel yedek ---
  /** `false` yalnızca prod dışı (refine). */
  RATE_LIMIT_ENABLED: bool('true'),
  /** Kimlik uçları (`/auth/*` IP bazlı, token üretimi aktör bazlı); Redis kesintisinde fail-closed. */
  RATE_LIMIT_AUTH: limitSpec(DEFAULT_RATE_LIMIT_POLICY.auth),
  RATE_LIMIT_READ: limitSpec(DEFAULT_RATE_LIMIT_POLICY.read),
  RATE_LIMIT_WRITE: limitSpec(DEFAULT_RATE_LIMIT_POLICY.write),
  RATE_LIMIT_ADMIN: limitSpec(DEFAULT_RATE_LIMIT_POLICY.admin),
  /** Tenant toplamı (kimlikli her istekte ikinci anahtar). */
  RATE_LIMIT_TENANT: limitSpec(DEFAULT_RATE_LIMIT_POLICY.tenant),

  // --- kimlik ---
  /** Flow çerezi JWE anahtarı (HKDF) — en az 32 karakter. */
  AUTH_SECRET: z.string().min(32),
  /** Prod'da true → `__Host-orbit_sid` + Secure. Varsayılan NODE_ENV'e göre (refine'da). */
  AUTH_COOKIE_SECURE: z.enum(['true', 'false']).optional(),
  /** Yalnızca AUTH_COOKIE_SECURE=false iken anlamlı (yerel). */
  AUTH_COOKIE_DOMAIN: z.string().min(1).optional(),
  /** `POST /auth/dev/login` — yalnızca prod dışı; kapalıyken route kaydedilmez. */
  AUTH_DEV_LOGIN: bool('false'),
  API_PUBLIC_URL: z.url().default('http://localhost:4000'),
  /** Login sonrası dönüş origin'i (returnTo yalnızca bu origin altında). */
  WEB_URL: z.url().default('http://localhost:3000'),
  OIDC_ISSUER: z.url().optional(),
  OIDC_CLIENT_ID: z.string().min(1).optional(),
  OIDC_CLIENT_SECRET: z.string().min(1).optional(),
  OIDC_REDIRECT_URI: z.url().optional(),
  OIDC_SCOPES: z.string().min(1).default('openid email profile'),
  /** `email_verified` claim'i vermeyen IdP'ler için operatör onayı (ADR-0005 karar 8). */
  OIDC_TRUST_EMAIL: bool('false'),
  SESSION_TTL_DAYS: z.coerce.number().int().min(1).max(365).default(30),
  SESSION_IDLE_DAYS: z.coerce.number().int().min(1).max(365).default(7),
});

export const apiEnvSchema = apiEnvObject
  .superRefine((env, ctx) => {
    if (env.AUTH_DEV_LOGIN && env.NODE_ENV === 'production') {
      ctx.addIssue({
        code: 'custom',
        path: ['AUTH_DEV_LOGIN'],
        message: 'AUTH_DEV_LOGIN production ortamında açılamaz',
      });
    }
    if (!env.AUTH_DEV_LOGIN) {
      for (const key of ['OIDC_ISSUER', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET'] as const) {
        if (!env[key]) {
          ctx.addIssue({
            code: 'custom',
            path: [key],
            message: `${key} zorunlu (AUTH_DEV_LOGIN kapalıyken OIDC yapılandırması şart)`,
          });
        }
      }
    }
    if (env.SESSION_IDLE_DAYS > env.SESSION_TTL_DAYS) {
      ctx.addIssue({
        code: 'custom',
        path: ['SESSION_IDLE_DAYS'],
        message: 'SESSION_IDLE_DAYS, SESSION_TTL_DAYS değerini aşamaz',
      });
    }
    if (!env.RATE_LIMIT_ENABLED && env.NODE_ENV === 'production') {
      ctx.addIssue({
        code: 'custom',
        path: ['RATE_LIMIT_ENABLED'],
        message: 'RATE_LIMIT_ENABLED production ortamında kapatılamaz',
      });
    }
  })
  .transform((env) => ({
    ...env,
    AUTH_COOKIE_SECURE: env.AUTH_COOKIE_SECURE
      ? env.AUTH_COOKIE_SECURE === 'true'
      : env.NODE_ENV === 'production',
    OIDC_REDIRECT_URI:
      env.OIDC_REDIRECT_URI ?? `${env.API_PUBLIC_URL.replace(/\/$/, '')}/auth/oidc/callback`,
    TRUST_PROXY: parseTrustProxy(env.TRUST_PROXY),
  }));

export type ApiConfig = z.infer<typeof apiEnvSchema>;

function parseTrustProxy(value: string): boolean | string[] {
  if (value === 'true') return true;
  if (value === 'false' || value.trim() === '') return false;
  return value.split(',').map((s) => s.trim());
}

/** `.env` (repo kökü) + ortam değişkenlerinden doğrulanmış yapılandırma üretir. Bilinmeyen anahtarlar atılır. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): ApiConfig {
  if (env === process.env) loadDotEnv();
  const result = apiEnvSchema.safeParse(env);
  if (!result.success) {
    const issues = result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Geçersiz API yapılandırması — ${issues}`);
  }
  return result.data;
}
