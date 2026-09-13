import { loadDotEnv } from '@orbit/core';
import { APP_DATABASE_URL_MESSAGE, isAppDatabaseUrl } from '@orbit/db';
import { z } from 'zod';

const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;

/**
 * Worker ortam şeması. migrator DSN alanı (`*_MIGRATOR`) bilinçli olarak YOKTUR: worker (outbox relay,
 * consumer'lar) da yalnızca RLS'e tabi orbit_app rolüyle bağlanır; çapraz-tenant işler
 * `db.tenant()` ile tenant tenant yürür (ADR-0002/0003).
 */
export const workerEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(LOG_LEVELS).default('info'),
  REDIS_URL: z.url().default('redis://localhost:6379'),
  /** Aynı anda işlenecek job sayısı. */
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(64).default(4),
  // P0.3'te (outbox relay) zorunlu olur
  DATABASE_URL: z.url().refine(isAppDatabaseUrl, { message: APP_DATABASE_URL_MESSAGE }).optional(),
});

export type WorkerConfig = z.infer<typeof workerEnvSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): WorkerConfig {
  if (env === process.env) loadDotEnv();
  const result = workerEnvSchema.safeParse(env);
  if (!result.success) {
    const issues = result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Geçersiz worker yapılandırması — ${issues}`);
  }
  return result.data;
}
