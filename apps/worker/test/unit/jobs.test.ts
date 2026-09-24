import { FixedClock } from '@orbit/core';
import type { Job } from 'bullmq';
import { describe, expect, it, vi } from 'vitest';

import {
  type HandlerRegistry,
  type JobContext,
  UnknownJobError,
  createProcessor,
  systemHandlers,
} from '../../src/jobs.js';

function fakeJob<T>(name: string, data: T, id = 'job-1'): Job<T> {
  // Sadece handler'ların kullandığı alanlar; gerçek Job (Redis) gerekmez.
  return { id, name, data } as unknown as Job<T>;
}

function fakeCtx(): JobContext {
  return {
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    clock: new FixedClock('2026-09-13T10:00:00.000Z'),
  };
}

describe('createProcessor', () => {
  it('dispatches to the handler registered under the job name', async () => {
    const handlers: HandlerRegistry = {
      double: async (job) => (job.data as { n: number }).n * 2,
    };
    const process = createProcessor(handlers, fakeCtx());

    await expect(process(fakeJob('double', { n: 21 }))).resolves.toBe(42);
  });

  it('passes the context (logger, clock) to the handler', async () => {
    const ctx = fakeCtx();
    const handler = vi.fn(async () => 'ok');
    const process = createProcessor({ noop: handler }, ctx);
    const job = fakeJob('noop', {});

    await process(job);

    expect(handler).toHaveBeenCalledWith(job, ctx);
  });

  it('throws UnknownJobError for unregistered job names instead of swallowing them', async () => {
    const process = createProcessor({}, fakeCtx());

    await expect(process(fakeJob('mystery', {}))).rejects.toBeInstanceOf(UnknownJobError);
    await expect(process(fakeJob('mystery', {}))).rejects.toThrow(
      'no handler registered for job "mystery"',
    );
  });

  it('propagates handler failures so BullMQ marks the job as failed', async () => {
    const process = createProcessor(
      {
        explode: async () => {
          throw new Error('boom');
        },
      },
      fakeCtx(),
    );

    await expect(process(fakeJob('explode', {}))).rejects.toThrow('boom');
  });
});

describe('system queue handlers', () => {
  it('ping answers with pong and the injected clock time', async () => {
    const ctx = fakeCtx();
    const process = createProcessor(systemHandlers, ctx);

    await expect(process(fakeJob('ping', {}, 'p1'))).resolves.toEqual({
      pong: 'pong',
      at: '2026-09-13T10:00:00.000Z',
    });
    await expect(process(fakeJob('ping', { echo: 'hi' }))).resolves.toMatchObject({ pong: 'hi' });
    expect(ctx.log.info).toHaveBeenCalledWith({ jobId: 'p1' }, 'ping');
  });
});
