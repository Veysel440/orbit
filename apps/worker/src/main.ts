import { createAuthzConsumers, createRedisCacheStore } from '@orbit/authz';
import { systemClock } from '@orbit/core';
import { createDb } from '@orbit/db';
import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import pino from 'pino';

import { loadConfig } from './config.js';
import { createConsumerRunner } from './events/consumer-runner.js';
import type { WorkerConsumer } from './events/registry.js';
import { createRelay } from './events/relay.js';
import { createRetryPolicy } from './events/retry.js';
import { EventStream } from './events/streams.js';
import { IDENTITY_JOBS, PURGE_SESSIONS_CRON, createIdentityJobHandlers } from './identity-jobs.js';
import { QUEUES, createProcessor, systemHandlers } from './jobs.js';

/**
 * Worker composition root (ADR-0001/0003):
 *   - outbox relay (leader) → Redis Streams
 *   - consumer runner: modüllerin `defineConsumer` ile tanımladığı consumer'lar (Faz 0'da boş liste)
 *   - BullMQ `system` kuyruğu (zamanlanmış/gecikmeli işler)
 */
const config = loadConfig();

const log = pino({
  level: config.LOG_LEVEL,
  ...(config.NODE_ENV === 'development'
    ? {
        transport: {
          target: 'pino-pretty',
          options: { colorize: true, translateTime: 'HH:MM:ss' },
        },
      }
    : {}),
});

const db = createDb({ url: config.DATABASE_URL, max: 5, applicationName: 'orbit-worker' });

// BullMQ, bloklayan komutlar (BRPOPLPUSH vb.) için `maxRetriesPerRequest: null` ister.
const redisOptions = {
  maxRetriesPerRequest: null,
  enableReadyCheck: false,
  lazyConnect: true,
} as const;
const bullConnection = new Redis(config.REDIS_URL, redisOptions);
const eventsConnection = new Redis(config.REDIS_URL, redisOptions);
// authz cache invalidation: ayrı bağlantı (bloklayan XREADGROUP bağlantısı paylaşılmaz — plan §10). Fail-fast:
// Redis kesintisinde SET kuyruklanıp asılı kalmasın, consumer hata alsın → retry → DLQ (staleness üst sınırı L2 TTL).
const cacheConnection = new Redis(config.REDIS_URL, {
  enableOfflineQueue: false,
  commandTimeout: 1000,
  maxRetriesPerRequest: 1,
  lazyConnect: true,
});
for (const conn of [bullConnection, eventsConnection, cacheConnection]) {
  conn.on('error', (error) => log.error({ err: error }, 'redis connection error'));
}

const stream = new EventStream(eventsConnection, {
  key: config.EVENTS_STREAM_KEY,
  dlqKey: config.EVENTS_DLQ_KEY,
  maxLen: config.EVENTS_STREAM_MAXLEN,
});

const relay = createRelay({
  db,
  stream,
  clock: systemClock,
  log,
  batchSize: config.RELAY_BATCH_SIZE,
  intervalMs: config.RELAY_INTERVAL_MS,
  leaderLock: config.RELAY_LEADER_LOCK,
});

/**
 * Modül consumer'ları (ADR-0003). authz (M7-P3): `authz.cache-invalidator` (gen token bump; anahtar ön eki
 * api ile aynı varsayılan) + `authz.referential-cleanup` (group/member/project silinince satır temizliği).
 * Sonrakiler: `...auditConsumers, ...notificationConsumers` (Faz 1+).
 */
const consumers: WorkerConsumer[] = [
  ...createAuthzConsumers({
    cache: createRedisCacheStore(cacheConnection),
    clock: systemClock,
    log,
  }),
];

const runner = createConsumerRunner({
  db,
  stream,
  clock: systemClock,
  log,
  consumers,
  retry: createRetryPolicy(config.CONSUMER_MAX_ATTEMPTS),
  blockMs: config.CONSUMER_BLOCK_MS,
});

const worker = new Worker(
  QUEUES.system,
  createProcessor(
    { ...systemHandlers, ...createIdentityJobHandlers({ db }) },
    { log, clock: systemClock },
  ),
  { connection: bullConnection, concurrency: config.WORKER_CONCURRENCY },
);

// Zamanlanmış işler (idempotent upsert; birden fazla instance aynı scheduler'ı paylaşır)
const systemQueue = new Queue(QUEUES.system, { connection: bullConnection });
await systemQueue.upsertJobScheduler(
  IDENTITY_JOBS.purgeSessions,
  { pattern: PURGE_SESSIONS_CRON },
  { name: IDENTITY_JOBS.purgeSessions, data: {} },
);

worker.on('ready', () => log.info({ queue: QUEUES.system }, 'bullmq worker ready'));
worker.on('completed', (job) => log.debug({ jobId: job.id, name: job.name }, 'job completed'));
worker.on('failed', (job, error) =>
  log.error({ jobId: job?.id, name: job?.name, err: error }, 'job failed'),
);
worker.on('error', (error) => log.error({ err: error }, 'worker error'));

let shuttingDown = false;
const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info({ signal }, 'shutting down');
  try {
    await runner.stop(); // mevcut mesaj bitsin, kalanlar PEL'de kalsın
    await relay.stop(); // leader lock bırakılır
    await worker.close();
    await systemQueue.close();
    await db.close();
    await Promise.allSettled([
      bullConnection.quit(),
      eventsConnection.quit(),
      cacheConnection.quit(),
    ]);
    process.exit(0);
  } catch (error) {
    log.error({ err: error }, 'shutdown failed');
    process.exit(1);
  }
};
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);

if (config.RELAY_ENABLED) await relay.start();
await runner.start();

log.info(
  {
    redis: config.REDIS_URL.replace(/\/\/.*@/, '//***@'),
    stream: config.EVENTS_STREAM_KEY,
    relay: config.RELAY_ENABLED
      ? { intervalMs: config.RELAY_INTERVAL_MS, batch: config.RELAY_BATCH_SIZE }
      : 'disabled',
    consumers: consumers.map((c) => c.name),
    bullmqConcurrency: config.WORKER_CONCURRENCY,
  },
  'worker started',
);
