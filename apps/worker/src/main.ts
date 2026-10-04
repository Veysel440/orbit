import { createAuthzConsumers, createRedisCacheStore } from '@orbit/authz';
import { systemClock } from '@orbit/core';
import { assertAppRole, assertSessionTimeouts, createDb } from '@orbit/db';
import { createIdentityReadPort } from '@orbit/identity';
import { bootStep, createLogger } from '@orbit/logging';
import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';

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

/** Log için Redis hedefi: yalnızca host/port/TLS (parola/kullanıcı/query hiç yazılmaz — db-specialist Adım 3). */
function describeRedisUrl(raw: string): { host: string; port: string; tls: boolean } {
  try {
    const url = new URL(raw);
    return { host: url.hostname, port: url.port || '6379', tls: url.protocol === 'rediss:' };
  } catch {
    return { host: 'invalid', port: '', tls: false };
  }
}

// ADR-0005 E4: api ile aynı logger (redaction); pretty yalnızca development
const log = createLogger({
  level: config.LOG_LEVEL,
  name: 'worker',
  pretty: config.NODE_ENV === 'development',
});

// ADR-0005 E6: worker toplu işler için daha uzun statement_timeout (30 s), boşta tx 10 s
const db = createDb({
  url: config.DATABASE_URL,
  max: 5,
  applicationName: 'orbit-worker',
  statementTimeoutMs: config.DB_STATEMENT_TIMEOUT_MS,
  idleInTransactionTimeoutMs: config.DB_IDLE_IN_TX_TIMEOUT_MS,
});

// BL-23: rol RLS'e tabi mi (superuser/BYPASSRLS DSN'i boot'ta durdurur; relay gibi `db.db` yolları dahil).
// BG-15: hata ham sürücü metniyle değil, logger'dan (serializeError maskesi) geçip exit(1)
await bootStep(log, 'assertAppRole', () => assertAppRole(db));
// ADR-0005 E6: startup GUC'ları gerçekten indi mi (pooler/ops kayması) — uyuşmazlıkta boot durur
await bootStep(log, 'assertSessionTimeouts', () =>
  assertSessionTimeouts(db.sql, {
    statementTimeoutMs: config.DB_STATEMENT_TIMEOUT_MS,
    idleInTransactionTimeoutMs: config.DB_IDLE_IN_TX_TIMEOUT_MS,
  }),
);
if (config.REDIS_ALLOW_INSECURE && config.NODE_ENV === 'production') {
  log.warn(
    "REDIS_ALLOW_INSECURE=true: prod Redis parolasız/TLS'siz (yalnızca güvenilir özel ağ — ADR-0005 E5)",
  );
}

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
// outbox relay yayın bağlantısı — FAIL-FAST (db-specialist Adım 3): XADD, açık bir DB tx'i (FOR UPDATE) içinde çağrılır;
// offline queue açık olsaydı Redis kesintisinde tx boşta beklerdi ve E6 `idle_in_transaction_session_timeout` (10 s)
// oturumu keserdi (FATAL 25P03) → tekrar yayın. Kuyruk kapalı + commandTimeout: tick hemen reddeder → rollback, kilit yok.
// Consumer'ların bloklayan XREADGROUP bağlantısı (`eventsConnection.duplicate()`) buradan AYRI: commandTimeout blockMs'i öldürür.
const relayConnection = new Redis(config.REDIS_URL, {
  enableOfflineQueue: false,
  commandTimeout: 5000,
  maxRetriesPerRequest: 1,
  lazyConnect: true,
});
for (const conn of [bullConnection, eventsConnection, cacheConnection, relayConnection]) {
  conn.on('error', (error) => log.error({ err: error }, 'redis connection error'));
}

const streamOptions = {
  key: config.EVENTS_STREAM_KEY,
  dlqKey: config.EVENTS_DLQ_KEY,
  maxLen: config.EVENTS_STREAM_MAXLEN,
};
const stream = new EventStream(eventsConnection, streamOptions);
const relayStream = new EventStream(relayConnection, streamOptions);

const relay = createRelay({
  db,
  stream: relayStream,
  clock: systemClock,
  log,
  batchSize: config.RELAY_BATCH_SIZE,
  intervalMs: config.RELAY_INTERVAL_MS,
  leaderLock: config.RELAY_LEADER_LOCK,
});

/**
 * Modül consumer'ları (ADR-0003). authz (M7-P3): `authz.cache-invalidator` (gen token bump; anahtar ön eki
 * api ile aynı varsayılan) + `authz.referential-cleanup` (group/member/project silinince satır temizliği; yeniden
 * davette kalıntı uzlaştırma — güncel durumu identity okuma port'undan okur, A7b BG-67/68).
 * Sonrakiler: `...auditConsumers, ...notificationConsumers` (Faz 1+).
 */
const consumers: WorkerConsumer[] = [
  ...createAuthzConsumers({
    cache: createRedisCacheStore(cacheConnection),
    clock: systemClock,
    log,
    identity: createIdentityReadPort(),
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
await bootStep(log, 'upsertJobScheduler', () =>
  systemQueue.upsertJobScheduler(
    IDENTITY_JOBS.purgeSessions,
    { pattern: PURGE_SESSIONS_CRON },
    { name: IDENTITY_JOBS.purgeSessions, data: {} },
  ),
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
      relayConnection.quit(),
    ]);
    process.exit(0);
  } catch (error) {
    log.error({ err: error }, 'shutdown failed');
    process.exit(1);
  }
};
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);

// fail-fast istemciler (offline queue kapalı) ilk komutta değil boot'ta bağlanır; başarısızlık yalnızca loglanır
await Promise.allSettled([cacheConnection.connect(), relayConnection.connect()]);
if (config.RELAY_ENABLED) await relay.start();
await runner.start();

log.info(
  {
    redis: describeRedisUrl(config.REDIS_URL),
    stream: config.EVENTS_STREAM_KEY,
    relay: config.RELAY_ENABLED
      ? { intervalMs: config.RELAY_INTERVAL_MS, batch: config.RELAY_BATCH_SIZE }
      : 'disabled',
    consumers: consumers.map((c) => c.name),
    bullmqConcurrency: config.WORKER_CONCURRENCY,
  },
  'worker started',
);
