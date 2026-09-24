import { uuidv7, type EventEnvelope } from '@orbit/core';
import { drizzleTx } from '@orbit/db';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createConsumerRunner } from '../../src/events/consumer-runner.js';
import type { WorkerConsumer } from '../../src/events/registry.js';
import { createRelay } from '../../src/events/relay.js';
import { createRetryPolicy, noBackoff } from '../../src/events/retry.js';
import {
  createHarness,
  probe,
  probeNotes,
  processedCount,
  waitFor,
  type Harness,
} from './harness.js';

describe('consumer runner (real Postgres + Redis)', () => {
  let h: Harness;
  const tenant = uuidv7();

  beforeAll(() => {
    h = createHarness();
  });
  beforeEach(() => h.reset());
  afterAll(() => h.close());

  const relay = () =>
    createRelay({ db: h.db, stream: h.stream, clock: h.clock, log: h.log, leaderLock: false });

  const runner = (
    consumers: WorkerConsumer[],
    overrides: Partial<Parameters<typeof createConsumerRunner>[0]> = {},
  ) =>
    createConsumerRunner({
      db: h.db,
      stream: h.stream,
      clock: h.clock,
      log: h.log,
      consumers,
      retry: createRetryPolicy(3, noBackoff),
      consumerId: 'test-consumer',
      blockMs: 100,
      autoclaimMinIdleMs: 0,
      ...overrides,
    });

  /**
   * Handler: probe tablosuna not yazar (iş yazımı) ve çağrıları kaydeder.
   * `failTimes`: ilk N deneme `Error('handler failure #n')` fırlatır · `failWith`: HER deneme verilen hatayı fırlatır
   * (sürücü hatası simülasyonu; BL-20 DLQ `error` alanı sözleşmesi).
   */
  const recording = (
    name: string,
    opts: { failTimes?: number; failWith?: Error; eventTypes?: WorkerConsumer['eventTypes'] } = {},
  ) => {
    const calls: { eventId: string; attempt: number; occurredAt: string; aggregateId: string }[] =
      [];
    let failures = 0;
    const consumer: WorkerConsumer = {
      name,
      eventTypes: opts.eventTypes ?? '*',
      handle: async (event, ctx) => {
        calls.push({
          eventId: event.eventId,
          attempt: ctx.attempt,
          occurredAt: event.occurredAt,
          aggregateId: event.aggregateId,
        });
        await drizzleTx(ctx.tx)
          .insert(probe)
          .values({
            id: uuidv7(),
            tenantId: event.tenantId,
            note: `${name}:${event.eventId}:${ctx.attempt}`,
          });
        if (opts.failWith) throw opts.failWith;
        if (failures < (opts.failTimes ?? 0)) {
          failures += 1;
          throw new Error(`handler failure #${failures}`);
        }
      },
    };
    return { consumer, calls };
  };

  it('processes a published event once, inside a tenant transaction, and acks it', async () => {
    const { consumer, calls } = recording('audit');
    const event = await h.publish(tenant, { payload: { hello: 'world' } });
    await relay().tick();

    const [result] = await runner([consumer]).drain();

    expect(result?.outcomes).toEqual(['processed']);
    expect(calls).toEqual([
      {
        eventId: event.eventId,
        attempt: 1,
        occurredAt: event.occurredAt,
        aggregateId: event.aggregateId,
      },
    ]);
    expect(await processedCount(h.truth, 'audit', event.eventId)).toBe(1);
    expect(await probeNotes(h.truth, tenant)).toEqual([`audit:${event.eventId}:1`]);
    expect(await h.stream.pendingCount('audit')).toBe(0);
  });

  it('(idempotency) the same event delivered twice runs the handler once', async () => {
    const { consumer, calls } = recording('audit');
    const event = await h.publish(tenant, {});
    await relay().tick();
    // Relay duplicate simülasyonu: aynı zarf ikinci kez stream'de
    const [copy] = (await h.stream.all()).map((m) => m.fields);
    await h.redis.xadd(h.stream.key, '*', ...Object.entries(copy!).flat());
    expect(await h.stream.length()).toBe(2);

    const [result] = await runner([consumer]).drain();

    expect(result?.outcomes).toEqual(['processed', 'duplicate']);
    expect(calls).toHaveLength(1);
    expect(await processedCount(h.truth, 'audit', event.eventId)).toBe(1);
    expect(await probeNotes(h.truth, tenant)).toHaveLength(1);
    expect(await h.stream.pendingCount('audit')).toBe(0); // ikisi de ACK
  });

  it('(idempotency, cross-restart) a second runner with a different consumer id also skips it', async () => {
    const { consumer, calls } = recording('audit');
    const event = await h.publish(tenant, {});
    await relay().tick();
    await runner([consumer]).drain();
    const [copy] = (await h.stream.all()).map((m) => m.fields);
    await h.redis.xadd(h.stream.key, '*', ...Object.entries(copy!).flat());

    const [result] = await runner([consumer], { consumerId: 'another-process' }).drain();

    expect(result?.outcomes).toEqual(['duplicate']);
    expect(calls).toHaveLength(1);
    expect(await processedCount(h.truth, 'audit', event.eventId)).toBe(1);
  });

  it('(failure → retry → DLQ) a failing handler is retried maxAttempts times, dead-lettered, and NOT marked processed', async () => {
    const { consumer, calls } = recording('audit', { failTimes: Infinity });
    const event = await h.publish(tenant, {});
    await relay().tick();

    const r = runner([consumer]);
    const [result] = await r.drain();

    expect(result?.outcomes).toEqual(['dead-lettered']);
    expect(calls.map((c) => c.attempt)).toEqual([1, 2, 3]);
    // processed_events'e YAZILMADI → replay mümkün; handler'ın iş yazımları rollback edildi
    expect(await processedCount(h.truth, 'audit', event.eventId)).toBe(0);
    expect(await probeNotes(h.truth, tenant)).toEqual([]);
    // Orijinal mesaj ACK'lendi (sonsuz döngü yok), DLQ'da tam kayıt var
    expect(await h.stream.pendingCount('audit')).toBe(0);
    const [letter] = await h.stream.deadLetters();
    // BL-20: DLQ `error` = describeError(err) — ham mesaj değil (sürücü metni/bağlı değer DLQ'ya ve stats'a sızmaz)
    expect(letter?.fields).toMatchObject({
      reason: 'handler_error',
      consumer: 'audit',
      attempts: '3',
      error: 'INTERNAL (Error)',
    });
    expect(JSON.parse(letter!.fields['fields']!)).toMatchObject({
      eventId: event.eventId,
      tenantId: tenant,
    });
    expect(r.stats()['audit']).toMatchObject({ deadLettered: 1, retries: 2 });
    expect(r.stats()['audit']?.lastError).toBe('INTERNAL (Error)');
  });

  it('BL-20: a handler failing with a Drizzle-like driver error dead-letters with a value-free description; neither DLQ error nor stats.lastError carries params or query text', async () => {
    // Arrange — drizzle-orm/errors.js ile birebir şekil (name atanmaz; params/cause enumerable)
    class DrizzleQueryError extends Error {
      query: string;
      params: unknown[];
      constructor(query: string, params: unknown[], cause?: unknown) {
        super(`Failed query: ${query}\nparams: ${params}`);
        this.query = query;
        this.params = params;
        this.cause = cause;
      }
    }
    class PostgresError extends Error {
      code?: string;
    }
    const driverError = new DrizzleQueryError(
      'update sessions set last_seen_at = $1 where secret_hash = $2',
      ['2026-09-13T12:00:00.000Z', 'secret-hash-value'],
      Object.assign(new PostgresError('canceling statement due to statement timeout'), {
        code: '57014',
      }),
    );
    const { consumer, calls } = recording('audit', { failWith: driverError });
    await h.publish(tenant, {});
    await relay().tick();

    // Act
    const r = runner([consumer]);
    const [result] = await r.drain();

    // Assert — yalnızca `error` alanı ve `lastError`: `fields.fields` orijinal payload'ı taşır (tasarım gereği)
    expect(result?.outcomes).toEqual(['dead-lettered']);
    expect(calls.map((c) => c.attempt)).toEqual([1, 2, 3]);
    const [letter] = await h.stream.deadLetters();
    expect(letter?.fields['error']).toBe('INTERNAL (DrizzleQueryError ← PostgresError 57014)');
    expect(letter?.fields['error']).not.toContain('secret-hash-value');
    expect(letter?.fields['error']).not.toContain('Failed query');
    const lastError = r.stats()['audit']?.lastError;
    expect(lastError).toBe('INTERNAL (DrizzleQueryError ← PostgresError 57014)');
    expect(lastError).not.toContain('secret-hash-value');
    expect(lastError).not.toContain('Failed query');
  });

  it('(transient failure) attempt 1 fails, attempt 2 succeeds → exactly one business write, no DLQ', async () => {
    const { consumer, calls } = recording('audit', { failTimes: 1 });
    const event = await h.publish(tenant, {});
    await relay().tick();

    const r = runner([consumer]);
    const [result] = await r.drain();

    expect(result?.outcomes).toEqual(['processed']);
    expect(calls.map((c) => c.attempt)).toEqual([1, 2]);
    expect(await probeNotes(h.truth, tenant)).toEqual([`audit:${event.eventId}:2`]); // 1. denemenin yazımı rollback
    expect(await processedCount(h.truth, 'audit', event.eventId)).toBe(1);
    expect(await h.stream.deadLetters()).toEqual([]);
    expect(r.stats()['audit']).toMatchObject({ processed: 1, retries: 1, deadLettered: 0 });
  });

  it('(ordering) events of the same aggregate are delivered in occurred_at order, end to end', async () => {
    const { consumer, calls } = recording('audit');
    const x = uuidv7();
    const y = uuidv7();
    const at = (s: string) => new Date(`2026-09-13T12:00:${s}.000Z`);
    // Yazılış sırası karışık: X@03, Y@02, X@01, Y@04, X@02
    await h.publish(tenant, { aggregateId: x, occurredAt: at('03') });
    await h.publish(tenant, { aggregateId: y, occurredAt: at('02') });
    await h.publish(tenant, { aggregateId: x, occurredAt: at('01') });
    await h.publish(tenant, { aggregateId: y, occurredAt: at('04') });
    await h.publish(tenant, { aggregateId: x, occurredAt: at('02') });
    await relay().tick();

    await runner([consumer]).drain();

    const of = (agg: string) => calls.filter((c) => c.aggregateId === agg).map((c) => c.occurredAt);
    expect(of(x)).toEqual([
      '2026-09-13T12:00:01.000Z',
      '2026-09-13T12:00:02.000Z',
      '2026-09-13T12:00:03.000Z',
    ]);
    expect(of(y)).toEqual(['2026-09-13T12:00:02.000Z', '2026-09-13T12:00:04.000Z']);
    // Genel teslim sırası da global occurred_at sırası (tek stream, sıralı consumer)
    expect(calls.map((c) => c.occurredAt)).toEqual([...calls.map((c) => c.occurredAt)].sort());
  });

  it("(filter) events outside the consumer's eventTypes are acked without running the handler", async () => {
    const { consumer, calls } = recording('notify', { eventTypes: ['issue.updated'] });
    const created = await h.publish(tenant, { eventType: 'issue.created' });
    const updated = await h.publish(tenant, { eventType: 'issue.updated' });
    await relay().tick();

    const [result] = await runner([consumer]).drain();

    expect(result?.outcomes).toEqual(['filtered', 'processed']);
    expect(calls.map((c) => c.eventId)).toEqual([updated.eventId]);
    expect(await processedCount(h.truth, 'notify', created.eventId)).toBe(0);
    expect(await h.stream.pendingCount('notify')).toBe(0);
  });

  it('(poison message) an unparseable entry goes to the DLQ and the runner keeps going', async () => {
    const { consumer, calls } = recording('audit');
    await h.redis.xadd(h.stream.key, '*', 'garbage', 'yes');
    const event = await h.publish(tenant, {});
    await relay().tick();

    const [result] = await runner([consumer]).drain();

    expect(result?.outcomes).toEqual(['poison', 'processed']);
    expect(calls.map((c) => c.eventId)).toEqual([event.eventId]);
    const letters = await h.stream.deadLetters();
    expect(letters).toHaveLength(1);
    expect(letters[0]?.fields).toMatchObject({
      reason: 'parse_error',
      consumer: 'audit',
      attempts: '0',
    });
    expect(letters[0]?.fields['error']).toMatch(/invalid event envelope/);
  });

  it('(restart) messages left pending by a dead consumer are reclaimed and processed once', async () => {
    const { consumer, calls } = recording('audit');
    const event = await h.publish(tenant, {});
    await relay().tick();
    // "Ölen" consumer mesajı okudu ama ACK'lemeden gitti → PEL'de
    await h.stream.ensureGroup('audit');
    const read = await h.stream.readNew('audit', 'dead-consumer', 10, 1);
    expect(read).toHaveLength(1);
    expect(await h.stream.pendingCount('audit')).toBe(1);

    const [result] = await runner([consumer], {
      consumerId: 'new-consumer',
      autoclaimMinIdleMs: 0,
    }).drain();

    expect(result?.outcomes).toEqual(['processed']);
    expect(calls.map((c) => c.eventId)).toEqual([event.eventId]);
    expect(await h.stream.pendingCount('audit')).toBe(0);
  });

  it('(restart, same consumer id) own pending messages are processed first', async () => {
    const { consumer, calls } = recording('audit');
    const first = await h.publish(tenant, { payload: { n: 1 } });
    await relay().tick();
    await h.stream.ensureGroup('audit');
    await h.stream.readNew('audit', 'test-consumer', 10, 1); // okundu, ACK'lenmedi (çökme)
    const second = await h.publish(tenant, { payload: { n: 2 } });
    await relay().tick();

    const [result] = await runner([consumer]).drain();

    expect(result?.outcomes).toEqual(['processed', 'processed']);
    expect(calls.map((c) => c.eventId)).toEqual([first.eventId, second.eventId]);
  });

  it('(live loop) start() processes events as the relay publishes them; stop() is clean', async () => {
    const { consumer, calls } = recording('audit');
    const r = runner([consumer]);
    const rl = createRelay({
      db: h.db,
      stream: h.stream,
      clock: h.clock,
      log: h.log,
      leaderLock: false,
      intervalMs: 20,
    });
    try {
      await r.start();
      await rl.start();
      const a = await h.publish(tenant, { payload: { n: 1 } });
      const b = await h.publish(tenant, { payload: { n: 2 } });
      // `calls` handler girişinde dolar; commit + XACK sonrası sinyal `stats().processed`
      await waitFor(() => r.stats()['audit']?.processed === 2, { timeoutMs: 8000 });
      expect(calls.map((c) => c.eventId)).toEqual([a.eventId, b.eventId]);
      expect(await processedCount(h.truth, 'audit')).toBe(2);
    } finally {
      await rl.stop();
      await r.stop();
    }
    expect(r.stats()['audit']).toMatchObject({ processed: 2, deadLettered: 0 });
    expect(await h.stream.pendingCount('audit')).toBe(0);
  });

  it('(two consumers) each consumer group processes every event independently', async () => {
    const a = recording('audit');
    const b = recording('notify');
    const event = await h.publish(tenant, {});
    await relay().tick();

    const results = await runner([a.consumer, b.consumer]).drain();

    expect(results.map((r) => [r.consumer, r.outcomes])).toEqual([
      ['audit', ['processed']],
      ['notify', ['processed']],
    ]);
    expect(a.calls).toHaveLength(1);
    expect(b.calls).toHaveLength(1);
    expect(await processedCount(h.truth, 'audit', event.eventId)).toBe(1);
    expect(await processedCount(h.truth, 'notify', event.eventId)).toBe(1);
  });

  it('(relay duplicate + consumer) an event published twice by a crashed relay is still processed once', async () => {
    const { consumer, calls } = recording('audit');
    const event = await h.publish(tenant, {});
    const dying = createRelay({
      db: h.db,
      stream: h.stream,
      clock: h.clock,
      log: h.log,
      leaderLock: false,
      afterPublish: async () => {
        throw new Error('crash after XADD');
      },
    });
    await expect(dying.tick()).rejects.toThrow('crash after XADD');
    await relay().tick();
    expect(await h.stream.length()).toBe(2);

    const [result] = await runner([consumer]).drain();

    expect(result?.outcomes).toEqual(['processed', 'duplicate']);
    expect(calls).toHaveLength(1);
    expect(await processedCount(h.truth, 'audit', event.eventId)).toBe(1);
  });

  it('envelope reaching the handler carries the full contract', async () => {
    let seen: EventEnvelope | undefined;
    const consumer: WorkerConsumer = {
      name: 'inspect',
      eventTypes: ['issue.updated'],
      handle: async (event) => {
        seen = event;
      },
    };
    const actor = uuidv7();
    const published = await h.publish(tenant, {
      payload: { changes: [{ field: 'status', from: 'To Do', to: 'Done' }] },
      actorId: actor,
      requestId: 'req-7',
      schemaVersion: 3,
    });
    await relay().tick();
    await runner([consumer]).drain();

    expect(seen).toEqual(published);
    expect(seen).toMatchObject({
      actorId: actor,
      requestId: 'req-7',
      schemaVersion: 3,
      tenantId: tenant,
    });
  });
});
