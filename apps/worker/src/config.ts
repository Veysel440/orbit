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
  /** Aynı anda işlenecek BullMQ job sayısı. */
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(64).default(4),
  /** Outbox relay ve consumer'lar DB ister (uygulama rolü; migrator/superuser adı reddedilir). */
  DATABASE_URL: z.url().refine(isAppDatabaseUrl, { message: APP_DATABASE_URL_MESSAGE }),

  // Event bus (ADR-0003)
  EVENTS_STREAM_KEY: z.string().min(1).default('orbit:events'),
  EVENTS_DLQ_KEY: z.string().min(1).default('orbit:events:dlq'),
  EVENTS_STREAM_MAXLEN: z.coerce.number().int().min(1000).default(1_000_000),
  RELAY_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  RELAY_INTERVAL_MS: z.coerce.number().int().min(10).max(60_000).default(200),
  RELAY_BATCH_SIZE: z.coerce.number().int().min(1).max(5000).default(500),
  RELAY_LEADER_LOCK: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  CONSUMER_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(20).default(5),
  CONSUMER_BLOCK_MS: z.coerce.number().int().min(100).max(30_000).default(1000),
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
