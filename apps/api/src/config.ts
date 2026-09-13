import { loadDotEnv } from '@orbit/core';
import { APP_DATABASE_URL_MESSAGE, isAppDatabaseUrl } from '@orbit/db';
import { z } from 'zod';

const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;

/**
 * API ortam şeması. Bilinçli olarak migrator DSN alanı (`*_MIGRATOR`) YOKTUR ve olmayacaktır:
 * uygulama yalnızca RLS'e tabi orbit_app rolüyle bağlanır (ADR-0002). Migrator/superuser adı taşıyan
 * bir DATABASE_URL boot'ta reddedilir; `db.tenant()` ayrıca gerçek rol niteliklerini denetler.
 */
export const apiEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(LOG_LEVELS).default('info'),
  API_HOST: z.string().min(1).default('0.0.0.0'),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  // P0.3'te (tenant-scoped client bağlanınca) zorunlu olur; health endpoint'i DB gerektirmez.
  DATABASE_URL: z.url().refine(isAppDatabaseUrl, { message: APP_DATABASE_URL_MESSAGE }).optional(),
  REDIS_URL: z.url().optional(),
});

export type ApiConfig = z.infer<typeof apiEnvSchema>;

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
