import { systemClock } from '@orbit/core';
import { Worker } from 'bullmq';
import { Redis } from 'ioredis';
import pino from 'pino';

import { loadConfig } from './config.js';
import { QUEUES, createProcessor, systemHandlers } from './jobs.js';

/**
 * Worker composition root. Faz 0'da tek kuyruk (`system`) ve `ping` job'ı var.
 * P0.3: outbox relay + `defineConsumer()` ile event consumer'ları buraya kaydedilir.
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

// BullMQ, bloklayan komutlar (BRPOPLPUSH vb.) için `maxRetriesPerRequest: null` ister.
const connection = new Redis(config.REDIS_URL, {
  maxRetriesPerRequest: null,
  enableReadyCheck: false,
  lazyConnect: true,
});
connection.on('error', (error) => log.error({ err: error }, 'redis connection error'));

const worker = new Worker(
  QUEUES.system,
  createProcessor(systemHandlers, { log, clock: systemClock }),
  {
    connection,
    concurrency: config.WORKER_CONCURRENCY,
  },
);

worker.on('ready', () => log.info({ queue: QUEUES.system }, 'worker ready'));
worker.on('completed', (job) => log.debug({ jobId: job.id, name: job.name }, 'job completed'));
worker.on('failed', (job, error) =>
  log.error({ jobId: job?.id, name: job?.name, err: error }, 'job failed'),
);
worker.on('error', (error) => log.error({ err: error }, 'worker error'));

const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
  log.info({ signal }, 'shutting down');
  try {
    await worker.close();
    await connection.quit();
    process.exit(0);
  } catch (error) {
    log.error({ err: error }, 'shutdown failed');
    process.exit(1);
  }
};
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);

log.info(
  { redis: config.REDIS_URL.replace(/\/\/.*@/, '//***@'), concurrency: config.WORKER_CONCURRENCY },
  'worker starting',
);
