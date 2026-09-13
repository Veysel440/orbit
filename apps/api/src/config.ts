import { loadDotEnv } from '@orbit/core';
import { z } from 'zod';

const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(LOG_LEVELS).default('info'),
  API_HOST: z.string().min(1).default('0.0.0.0'),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  // P0.2'de (tenant-scoped client) zorunlu olur; health endpoint'i DB gerektirmez.
  DATABASE_URL: z.url().optional(),
  REDIS_URL: z.url().optional(),
});

export type ApiConfig = z.infer<typeof envSchema>;

/** `.env` (repo kökü) + ortam değişkenlerinden doğrulanmış yapılandırma üretir. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): ApiConfig {
  if (env === process.env) loadDotEnv();
  const result = envSchema.safeParse(env);
  if (!result.success) {
    const issues = result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Geçersiz API yapılandırması — ${issues}`);
  }
  return result.data;
}
