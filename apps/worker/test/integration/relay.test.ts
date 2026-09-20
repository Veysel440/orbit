import { uuidv7, type EventEnvelope } from '@orbit/core';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createRelay } from '../../src/events/relay.js';
import { EventStream, fieldsToEnvelope } from '../../src/events/streams.js';
import { createHarness, unpublishedIds, waitFor, type Harness } from './harness.js';

describe('outbox relay (real Postgres + Redis)', () => {
  let h: Harness;
  const tenant = uuidv7();

  beforeAll(() => {
    h = createHarness();
  });
  beforeEach(() => h.reset());
  afterAll(() => h.close());

  const streamEnvelopes = async (): Promise<EventEnvelope[]> =>
    (await h.stream.all()).map((m) => fieldsToEnvelope(m.fields));

  const baseRelay = (overrides: Partial<Parameters<typeof createRelay>[0]> = {}) =>
    createRelay({
      db: h.db,
      stream: h.stream,
      clock: h.clock,
      log: h.log,
      leaderLock: false,
      ...overrides,
    });

  it('publishes pending events to the stream in (occurred_at, id) order and marks them published', async () => {
    const aggregateId = uuidv7();
    const times = ['12:00:03', '12:00:01', '12:00:02', '12:00:01'].map(
      (t) => new Date(`2026-09-13T${t}.000Z`),
    );
    const published: EventEnvelope[] = [];
    for (const occurredAt of times) {
      published.push(
        await h.publish(tenant, {
          aggregateId,
          occurredAt,
          payload: { t: occurredAt.toISOString() },
        }),
      );
    }

    const result = await baseRelay().tick();

    expect(result).toMatchObject({ claimed: 4, published: 4 });
    const inStream = await streamEnvelopes();
    expect(inStream.map((e) => e.occurredAt)).toEqual([
      '2026-09-13T12:00:01.000Z',
      '2026-09-13T12:00:01.000Z', // aynı ms → uuidv7 id sırası (monoton)
      '2026-09-13T12:00:02.000Z',
      '2026-09-13T12:00:03.000Z',
    ]);
    const sameMs = inStream.filter((e) => e.occurredAt.endsWith('01.000Z')).map((e) => e.eventId);
    expect(sameMs).toEqual([...sameMs].sort());
    expect(inStream[0]).toMatchObject({
      tenantId: tenant,
      aggregateId,
      eventType: 'issue.updated',
      schemaVersion: 1,
    });
    expect(await unpublishedIds(h.truth)).toEqual([]);

    // İkinci tick: hiçbir şey yok, tekrar yayın yok
    expect(await baseRelay().tick()).toEqual({ claimed: 0, published: 0, eventIds: [] });
    expect(await h.stream.length()).toBe(4);
  });

  it('(crash-recovery) relay dies BEFORE XADD → nothing marked, nothing lost; restart publishes exactly once', async () => {
    const events = await Promise.all([1, 2, 3].map((n) => h.publish(tenant, { payload: { n } })));
    const ids = events.map((e) => e.eventId).sort();

    const dying = baseRelay({
      beforePublish: async () => {
        throw new Error('relay process died before XADD');
      },
    });
    await expect(dying.tick()).rejects.toThrow('died before XADD');

    // Transaction geri alındı: stream boş, satırlar hâlâ yayınlanmamış
    expect(await h.stream.length()).toBe(0);
    expect((await unpublishedIds(h.truth)).sort()).toEqual(ids);

    // "Yeniden başlayan" relay
    const restarted = baseRelay();
    expect((await restarted.tick()).published).toBe(3);
    const inStream = await streamEnvelopes();
    expect(inStream.map((e) => e.eventId).sort()).toEqual(ids);
    expect(new Set(inStream.map((e) => e.eventId)).size).toBe(3);
    expect(await unpublishedIds(h.truth)).toEqual([]);
  });

  it('(crash-recovery) relay dies AFTER XADD but before commit → duplicate on the stream, never a loss', async () => {
    const events = await Promise.all([1, 2].map((n) => h.publish(tenant, { payload: { n } })));
    const ids = events.map((e) => e.eventId).sort();

    const dying = baseRelay({
      afterPublish: async () => {
        throw new Error('relay process died after XADD, before COMMIT');
      },
    });
    await expect(dying.tick()).rejects.toThrow('before COMMIT');

    // XADD batch atomik olarak yazıldı ama DB rollback: satırlar yayınlanmamış görünür
    expect(await h.stream.length()).toBe(2);
    expect((await unpublishedIds(h.truth)).sort()).toEqual(ids);

    // Restart → aynı 2 event ikinci kez yayınlanır (at-least-once); kayıp yok. Consumer idempotency bunu süzer (consumer testleri).
    expect((await baseRelay().tick()).published).toBe(2);
    const inStream = await streamEnvelopes();
    expect(inStream).toHaveLength(4);
    expect([...new Set(inStream.map((e) => e.eventId))].sort()).toEqual(ids);
    expect(await unpublishedIds(h.truth)).toEqual([]);
  });

  it('(two relay instances) FOR UPDATE SKIP LOCKED: no event is claimed or published twice', async () => {
    const total = 200;
    const tenants = [uuidv7(), uuidv7()];
    // Seed: iki tenant, occurred_at clock ile artar
    for (let i = 0; i < total; i += 1) {
      h.clock.advance(1);
      await h.publish(tenants[i % tenants.length]!, { payload: { i } });
    }
    expect(await unpublishedIds(h.truth)).toHaveLength(total);

    // İki instance aynı anda: ilk turda ikisi de claim ettikten sonra yayınlasın (çakışmayı zorla)
    let arrived = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const barrier = async () => {
      arrived += 1;
      if (arrived >= 2) release();
      await gate;
    };
    const relayA = baseRelay({ batchSize: 30, beforePublish: barrier });
    const relayB = baseRelay({ batchSize: 30, beforePublish: barrier });

    const claimedBy = { A: [] as string[], B: [] as string[] };
    for (let round = 0; round < 20; round += 1) {
      const [a, b] = await Promise.all([relayA.tick(), relayB.tick()]);
      claimedBy.A.push(...a.eventIds);
      claimedBy.B.push(...b.eventIds);
      if (a.claimed === 0 && b.claimed === 0) break;
    }

    const all = [...claimedBy.A, ...claimedBy.B];
    expect(all).toHaveLength(total);
    expect(new Set(all).size).toBe(total); // ayrık kümeler, çift claim yok
    expect(claimedBy.A.length).toBeGreaterThan(0);
    expect(claimedBy.B.length).toBeGreaterThan(0);

    const inStream = await streamEnvelopes();
    expect(inStream).toHaveLength(total);
    expect(new Set(inStream.map((e) => e.eventId)).size).toBe(total); // stream'de her event tam 1 kez
    expect(await unpublishedIds(h.truth)).toEqual([]);
  });

  it('(leader lock) a second instance stays on standby until the leader stops', async () => {
    const relayA = baseRelay({ leaderLock: true, intervalMs: 20, standbyIntervalMs: 30 });
    const relayB = baseRelay({ leaderLock: true, intervalMs: 20, standbyIntervalMs: 30 });
    try {
      await relayA.start();
      await waitFor(() => relayA.stats().leader);
      await relayB.start();
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(relayB.stats().leader).toBe(false);
      expect(relayB.stats().ticks).toBe(0);

      await h.publish(tenant, { payload: { who: 'A' } });
      await waitFor(() => relayA.stats().published === 1);
      expect(relayB.stats().published).toBe(0);

      // Leader durunca standby devralır ve yayınlar
      await relayA.stop();
      await waitFor(() => relayB.stats().leader);
      await h.publish(tenant, { payload: { who: 'B' } });
      await waitFor(() => relayB.stats().published === 1);
      expect(await h.stream.length()).toBe(2);
      expect(relayB.stats().lagMs).toBe(0);
    } finally {
      await relayA.stop();
      await relayB.stop();
    }
  });

  it('(fail-fast publish connection) Redis unreachable → tick rejects within commandTimeout, rows stay unpublished, DB tx released', async () => {
    // main.ts ile aynı istemci profili: offline queue kapalı + commandTimeout → XADD tx içinde beklemez (E6 idle-in-tx 10 s)
    const dead = new Redis('redis://127.0.0.1:1', {
      enableOfflineQueue: false,
      commandTimeout: 500,
      maxRetriesPerRequest: 1,
      lazyConnect: true,
    });
    dead.on('error', () => undefined);
    const deadStream = new EventStream(dead, {
      key: h.stream.key,
      dlqKey: h.stream.dlqKey,
      maxLen: 10_000,
    });
    const relay = baseRelay({ stream: deadStream });
    try {
      const published = await h.publish(tenant, { payload: { n: 1 } });
      const t0 = Date.now();
      await expect(relay.tick()).rejects.toThrow();
      expect(Date.now() - t0).toBeLessThan(3000);
      expect(await unpublishedIds(h.truth)).toEqual([published.eventId]); // rollback: satır serbest, yayınlanmamış
      // DB tx serbest kaldı: aynı satır sağlıklı stream ile hemen yayınlanır
      const ok = await baseRelay().tick();
      expect(ok.published).toBe(1);
      expect(await unpublishedIds(h.truth)).toEqual([]);
    } finally {
      dead.disconnect();
    }
  });

  it('a running relay reports failures without dying and recovers on the next tick', async () => {
    let failOnce = true;
    const relay = baseRelay({
      intervalMs: 10,
      beforePublish: async () => {
        if (failOnce) {
          failOnce = false;
          throw new Error('transient redis blip');
        }
      },
    });
    try {
      await relay.start();
      await h.publish(tenant, { payload: { n: 1 } });
      await waitFor(() => relay.stats().published === 1);
      expect(relay.stats().failures).toBe(1);
      // BL-20: stats.lastError = describeError(err) — ham mesaj (sürücü metni/bağlı değer taşıyabilir) değil
      expect(relay.stats().lastError).toBe('INTERNAL (Error)');
      expect(await h.stream.length()).toBe(1);
    } finally {
      await relay.stop();
    }
  });
});
