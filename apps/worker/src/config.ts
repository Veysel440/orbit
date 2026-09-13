import { loadDotEnv } from '@orbit/core';
import { z } from 'zod';

const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(LOG_LEVELS).default('info'),
  REDIS_URL: z.url().default('redis://localhost:6379'),
  /** Aynı anda işlenecek job sayısı. */
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(64).default(4),
  // P0.2/P0.3'te (outbox relay) zorunlu olur
  DATABASE_URL: z.url().optional(),
});

export type WorkerConfig = z.infer<typeof envSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): WorkerConfig {
  if (env === process.env) loadDotEnv();
  const result = envSchema.safeParse(env);
  if (!result.success) {
    const issues = result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Geçersiz worker yapılandırması — ${issues}`);
  }
  return result.data;
}
