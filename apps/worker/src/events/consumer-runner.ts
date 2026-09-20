import { hostname } from 'node:os';

import {
  consumerAccepts,
  describeError,
  type Clock,
  type EventEnvelope,
  type Logger,
} from '@orbit/core';
import { markProcessed, type DbConnection } from '@orbit/db';

import { registerConsumers, type WorkerConsumer } from './registry.js';
import { createRetryPolicy, type RetryPolicy } from './retry.js';
import { abortableSleep } from './sleep.js';
import {
  EnvelopeParseError,
  fieldsToEnvelope,
  type EventStream,
  type StreamMessage,
} from './streams.js';

/**
 * Consumer runner (ADR-0003): her consumer = kendi Redis consumer group'u; mesajlar consumer başına SIRALI işlenir
 * (aynı aggregate'in event'leri occurred_at sırasıyla). Her mesaj için:
 *
 *   db.tenant(event.tenantId, tx => { markProcessed(tx) → false ise duplicate (handler ÇALIŞMAZ); handler(event, {tx}) })
 *   başarı → XACK · hata → backoff → tekrar (maxAttempts) → DLQ + XACK (processed_events'e yazılmadı, replay edilebilir)
 *
 * Restart/çökme: önce kendi PEL'i (STREAMS key 0), sonra ölü consumer'ların mesajları (XAUTOCLAIM), sonra yeni ('>').
 */

export type MessageOutcome = 'processed' | 'duplicate' | 'filtered' | 'dead-lettered' | 'poison';

export interface ConsumerRunnerOptions {
  db: DbConnection;
  stream: EventStream;
  clock: Clock;
  log: Logger;
  consumers: readonly WorkerConsumer[];
  retry?: RetryPolicy;
  /** Redis consumer adı (PEL sahibi). Varsayılan: hostname:pid. */
  consumerId?: string;
  /** XREADGROUP BLOCK süresi (ms). Kapanış gecikmesinin üst sınırı. */
  blockMs?: number;
  batchSize?: number;
  /** XAUTOCLAIM için min idle (ms): bu süredir ACK'lenmemiş başkasının mesajı devralınır. */
  autoclaimMinIdleMs?: number;
}

export interface ConsumerStats {
  processed: number;
  duplicates: number;
  filtered: number;
  deadLettered: number;
  poison: number;
  retries: number;
  lastError: string | null;
}

export interface DrainResult {
  consumer: string;
  outcomes: MessageOutcome[];
}

export interface ConsumerRunner {
  /** Uzun süreli döngüleri başlatır (her consumer için bir tane). */
  start(): Promise<void>;
  /** Mevcut mesaj bitince döngüleri durdurur, bağlantıları kapatır. */
  stop(): Promise<void>;
  /**
   * Bloklamadan tek geçiş: kendi pending'i + autoclaim + yeni mesajlar, kuyruk boşalana kadar.
   * Testler ve tek seferlik işleme için.
   */
  drain(consumerName?: string): Promise<DrainResult[]>;
  stats(): Record<string, ConsumerStats>;
}

export function createConsumerRunner(options: ConsumerRunnerOptions): ConsumerRunner {
  const registry = registerConsumers(options.consumers);
  const retry = options.retry ?? createRetryPolicy();
  const consumerId = options.consumerId ?? `${hostname()}:${process.pid}`;
  const blockMs = options.blockMs ?? 1000;
  const batchSize = options.batchSize ?? 50;
  const autoclaimMinIdleMs = options.autoclaimMinIdleMs ?? 30_000;
  const { db, clock, log } = options;

  const stats = new Map<string, ConsumerStats>();
  for (const name of registry.keys()) {
    stats.set(name, {
      processed: 0,
      duplicates: 0,
      filtered: 0,
      deadLettered: 0,
      poison: 0,
      retries: 0,
      lastError: null,
    });
  }
  const statsOf = (name: string): ConsumerStats => stats.get(name)!;

  let running = false;
  let abort = new AbortController();
  const loops: Promise<void>[] = [];
  const loopStreams: EventStream[] = [];

  async function runHandler(
    consumer: WorkerConsumer,
    envelope: EventEnvelope,
    attempt: number,
  ): Promise<'processed' | 'duplicate'> {
    return db.tenant(envelope.tenantId, async (tx) => {
      const fresh = await markProcessed(tx, {
        tenantId: envelope.tenantId,
        consumer: consumer.name,
        eventId: envelope.eventId,
      });
      if (!fresh) return 'duplicate';
      await consumer.handle(envelope, { tx, log, clock, attempt });
      return 'processed';
    });
  }

  async function processMessage(
    stream: EventStream,
    consumer: WorkerConsumer,
    message: StreamMessage,
  ): Promise<MessageOutcome> {
    const s = statsOf(consumer.name);
    let envelope: EventEnvelope;
    try {
      envelope = fieldsToEnvelope(message.fields);
    } catch (error) {
      // zod `reason` metni güvenli; beklenmeyen hata için yalnızca sınıflandırma (DLQ `error` = describeError kuralı)
      const reason = error instanceof EnvelopeParseError ? error.message : describeError(error);
      log.error({ consumer: consumer.name, streamId: message.id, reason }, 'poison message → DLQ');
      await stream.toDeadLetter({
        reason: 'parse_error',
        consumer: consumer.name,
        streamId: message.id,
        attempts: 0,
        error: reason,
        failedAt: clock.now().toISOString(),
        fields: message.fields,
      });
      await stream.ack(consumer.name, [message.id]);
      s.poison += 1;
      return 'poison';
    }

    if (!consumerAccepts(consumer, envelope.eventType)) {
      await stream.ack(consumer.name, [message.id]);
      s.filtered += 1;
      return 'filtered';
    }

    for (let attempt = 1; attempt <= retry.maxAttempts; attempt += 1) {
      try {
        const outcome = await runHandler(consumer, envelope, attempt);
        await stream.ack(consumer.name, [message.id]);
        if (outcome === 'duplicate') s.duplicates += 1;
        else s.processed += 1;
        return outcome;
      } catch (error) {
        // DLQ `error` alanı ve `lastError` pino dışı sink: sürücü metni/bağlı değer yerine güvenli tanım (BL-20)
        const errorMessage = describeError(error);
        s.lastError = errorMessage;
        if (attempt < retry.maxAttempts) {
          s.retries += 1;
          log.warn(
            { consumer: consumer.name, eventId: envelope.eventId, attempt, err: error },
            'consumer handler failed; retrying',
          );
          await abortableSleep(retry.backoffMs(attempt), abort.signal);
          continue;
        }
        log.error(
          { consumer: consumer.name, eventId: envelope.eventId, attempts: attempt, err: error },
          'consumer handler failed; dead-lettering',
        );
        await stream.toDeadLetter({
          reason: 'handler_error',
          consumer: consumer.name,
          streamId: message.id,
          attempts: attempt,
          error: errorMessage,
          failedAt: clock.now().toISOString(),
          fields: message.fields,
        });
        await stream.ack(consumer.name, [message.id]);
        s.deadLettered += 1;
        return 'dead-lettered';
      }
    }
    /* istanbul ignore next -- döngü her zaman return eder */
    throw new Error('unreachable');
  }

  async function processBatch(
    stream: EventStream,
    consumer: WorkerConsumer,
    messages: readonly StreamMessage[],
    outcomes?: MessageOutcome[],
  ): Promise<void> {
    for (const message of messages) {
      const outcome = await processMessage(stream, consumer, message);
      outcomes?.push(outcome);
      if (!running && outcomes === undefined) return; // stop(): mevcut mesaj bitti, kalanlar PEL'de kalır
    }
  }

  /** Pending (kendi PEL'i) + autoclaim + yeni mesajlar; bloklamaz; kuyruk boşalana kadar. */
  async function drainConsumer(
    stream: EventStream,
    consumer: WorkerConsumer,
  ): Promise<DrainResult> {
    await stream.ensureGroup(consumer.name);
    const outcomes: MessageOutcome[] = [];

    for (;;) {
      const pending = await stream.readOwnPending(consumer.name, consumerId, batchSize);
      if (pending.length === 0) break;
      await processBatch(stream, consumer, pending, outcomes);
    }
    for (;;) {
      const claimed = await stream.autoclaim(
        consumer.name,
        consumerId,
        autoclaimMinIdleMs,
        batchSize,
      );
      if (claimed.length === 0) break;
      await processBatch(stream, consumer, claimed, outcomes);
    }
    for (;;) {
      const fresh = await stream.readNew(consumer.name, consumerId, batchSize, 1);
      if (fresh.length === 0) break;
      await processBatch(stream, consumer, fresh, outcomes);
    }
    return { consumer: consumer.name, outcomes };
  }

  async function consumerLoop(consumer: WorkerConsumer): Promise<void> {
    const stream = options.stream.duplicate();
    loopStreams.push(stream);
    try {
      await stream.ensureGroup(consumer.name);
      // 1) restart sonrası kendi ACK'lenmemiş mesajları
      const pending = await stream.readOwnPending(consumer.name, consumerId, batchSize);
      await processBatch(stream, consumer, pending);

      let cycle = 0;
      while (running) {
        // 2) periyodik olarak ölü consumer'ların mesajlarını devral
        if (cycle % 10 === 0) {
          const claimed = await stream.autoclaim(
            consumer.name,
            consumerId,
            autoclaimMinIdleMs,
            batchSize,
          );
          await processBatch(stream, consumer, claimed);
        }
        cycle += 1;
        // 3) yeni mesajlar (BLOCK)
        try {
          const fresh = await stream.readNew(consumer.name, consumerId, batchSize, blockMs);
          await processBatch(stream, consumer, fresh);
        } catch (error) {
          if (!running) break;
          statsOf(consumer.name).lastError = describeError(error);
          log.error({ consumer: consumer.name, err: error }, 'consumer loop error');
          await abortableSleep(blockMs, abort.signal);
        }
      }
    } finally {
      await stream.close();
    }
  }

  return {
    async start() {
      if (running) return;
      running = true;
      abort = new AbortController();
      for (const consumer of registry.values()) loops.push(consumerLoop(consumer));
      log.info({ consumers: [...registry.keys()], consumerId }, 'consumer runner started');
    },
    async stop() {
      if (!running) return;
      running = false;
      abort.abort();
      await Promise.allSettled(loops);
      loops.length = 0;
      loopStreams.length = 0;
      log.info({ stats: Object.fromEntries(stats) }, 'consumer runner stopped');
    },
    async drain(consumerName) {
      const targets = consumerName
        ? [registry.get(consumerName) ?? failUnknown(consumerName)]
        : [...registry.values()];
      const results: DrainResult[] = [];
      for (const consumer of targets) results.push(await drainConsumer(options.stream, consumer));
      return results;
    },
    stats: () => Object.fromEntries([...stats].map(([name, s]) => [name, { ...s }])),
  };
}

function failUnknown(name: string): never {
  throw new Error(`unknown consumer "${name}"`);
}
