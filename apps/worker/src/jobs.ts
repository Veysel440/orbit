import type { Clock } from '@orbit/core';
import type { Job } from 'bullmq';

/**
 * Kuyruk adları. Her modül kendi kuyruğunu burada tanımlar; consumer'lar `apps/worker/src/main.ts`'de
 * kaydedilir (ADR-0001 composition root). Event taşıma (outbox → Redis Streams) P0.3'te ayrı gelir;
 * BullMQ yalnızca zamanlanmış/gecikmeli/tekrar denemeli *iş* kuyruğu için kullanılır.
 */
export const QUEUES = {
  system: 'system',
} as const;

export type QueueName = (typeof QUEUES)[keyof typeof QUEUES];

export interface JobLogger {
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

/** Handler'lara enjekte edilen bağımlılıklar (DI container yok; test'te fake verilir). */
export interface JobContext {
  log: JobLogger;
  clock: Clock;
}

export type JobHandler<TData = unknown, TResult = unknown> = (
  job: Job<TData>,
  ctx: JobContext,
) => Promise<TResult>;

export type HandlerRegistry = Record<string, JobHandler>;

export class UnknownJobError extends Error {
  constructor(readonly jobName: string) {
    super(`no handler registered for job "${jobName}"`);
    this.name = 'UnknownJobError';
  }
}

/**
 * Job adına göre handler seçen BullMQ processor'ı üretir. Bilinmeyen job adı hata fırlatır
 * (job "failed" olur, sessizce yutulmaz — DLQ/alarm için görünür kalır).
 */
export function createProcessor(handlers: HandlerRegistry, ctx: JobContext) {
  return async (job: Job): Promise<unknown> => {
    const handler = handlers[job.name];
    if (!handler) throw new UnknownJobError(job.name);
    return handler(job, ctx);
  };
}

/** Sağlık/duman testi için: `{ name: 'ping' }` → `{ pong, at }`. */
export const pingHandler: JobHandler<{ echo?: string }, { pong: string; at: string }> = async (
  job,
  ctx,
) => {
  ctx.log.info({ jobId: job.id }, 'ping');
  return { pong: job.data.echo ?? 'pong', at: ctx.clock.now().toISOString() };
};

export const systemHandlers: HandlerRegistry = {
  ping: pingHandler as JobHandler,
};
