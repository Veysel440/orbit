import { FixedClock, uuidv7 } from '@orbit/core';
import { eq, sql } from 'drizzle-orm';
import postgres, { type Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createDb, type DbConnection } from '../../src/client.js';
import { drizzleTx, type TenantTx } from '../../src/tenant.js';
import {
  claimUnpublished,
  markProcessed,
  markPublished,
  outboxStats,
  publishToOutbox,
  toEnvelope,
} from '../../src/outbox.js';
import { outboxEvents, processedEvents } from '../../src/schema/index.js';
import { resolveTestDbUrls } from './env.js';

/** Drizzle/postgres.js hata zincirinden Postgres SQLSTATE kodunu ve mesajını çıkarır. */
function pgError(error: unknown): { code: string; message: string } | null {
  for (let e: unknown = error; e instanceof Error; e = e.cause) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return { code, message: e.message };
  }
  return null;
}

const NOT_NULL_VIOLATION = '23502';
const INSUFFICIENT_PRIVILEGE = '42501';

describe('outbox_events: atomicity and tenant guards', () => {
  const urls = resolveTestDbUrls();
  const clock = new FixedClock('2026-09-13T12:00:00.000Z');
  let app: DbConnection;
  let truth: Sql; // migrator (BYPASSRLS) — gerçek durum doğrulaması
  const tenantA = uuidv7();
  const tenantB = uuidv7();

  const input = (overrides: Partial<Parameters<typeof publishToOutbox>[1]> = {}) => ({
    aggregateType: 'issue',
    aggregateId: uuidv7(),
    eventType: 'issue.created',
    payload: { summary: 'hello' },
    ...overrides,
  });

  beforeAll(() => {
    app = createDb({ url: urls.app, max: 5, applicationName: 'orbit-int-outbox' });
    truth = postgres(urls.migrator, { max: 1, onnotice: () => undefined });
  });

  afterAll(async () => {
    await app.close();
    await truth.end({ timeout: 5 });
  });

  it('publishToOutbox writes the event in the tenant transaction and returns the envelope', async () => {
    const aggregateId = uuidv7();
    const envelope = await app.tenant(tenantA, (tx) =>
      publishToOutbox(
        tx,
        input({ aggregateId, actorId: tenantA, requestId: 'req-1', schemaVersion: 2 }),
        { clock },
      ),
    );

    expect(envelope).toMatchObject({
      tenantId: tenantA,
      aggregateType: 'issue',
      aggregateId,
      eventType: 'issue.created',
      schemaVersion: 2,
      payload: { summary: 'hello' },
      actorId: tenantA,
      requestId: 'req-1',
      occurredAt: '2026-09-13T12:00:00.000Z',
    });
    expect(envelope.eventId).toMatch(/^[0-9a-f-]{36}$/);

    const [row] = await truth<{ tenant_id: string; published_at: string | null }[]>`
      SELECT tenant_id, published_at FROM outbox_events WHERE id = ${envelope.eventId}`;
    expect(row).toEqual({ tenant_id: tenantA, published_at: null });
  });

  it('(atomicity) rolling back the business transaction leaves NO outbox row', async () => {
    let eventId = '';
    await expect(
      app.tenant(tenantA, async (tx) => {
        const envelope = await publishToOutbox(tx, input(), { clock });
        eventId = envelope.eventId;
        throw new Error('business rule failed after publish');
      }),
    ).rejects.toThrow('business rule failed');

    expect(eventId).not.toBe('');
    const rows = await truth`SELECT 1 FROM outbox_events WHERE id = ${eventId}`;
    expect(rows).toEqual([]);
  });

  it('(a) INSERT without app.tenant_id → NOT NULL violation on tenant_id (23502)', async () => {
    // Tenant bağlamı YOK: publishToOutbox tenant_id vermez → DEFAULT NULL → NOT NULL kısıtı
    let error: unknown;
    try {
      // DB hattı: tenant_id verilmeyen ham INSERT (publishToOutbox tutamaksız çağrılamaz — aşağıda)
      await app.db.transaction((tx) =>
        tx.insert(outboxEvents).values({
          id: uuidv7(),
          aggregateType: 'issue',
          aggregateId: uuidv7(),
          eventType: 'issue.created',
          payload: {},
          occurredAt: clock.now(),
        }),
      );
    } catch (e) {
      error = e;
    }
    const pg = pgError(error);
    expect(pg?.code).toBe(NOT_NULL_VIOLATION);
    expect(pg?.message).toMatch(/tenant_id/);

    // Uygulama hattı: db.tenant() tutamağı olmayan tx ile publishToOutbox DB'ye gitmeden reddedilir
    await expect(
      app.db.transaction((tx) => publishToOutbox(tx as unknown as TenantTx, input(), { clock })),
    ).rejects.toThrow(/db\.tenant/);

    // Aynı şey ham SQL ile de (drizzle dışı yol)
    const rawApp = postgres(urls.app, { max: 1, onnotice: () => undefined });
    try {
      await expect(
        rawApp`INSERT INTO outbox_events (id, aggregate_type, aggregate_id, event_type, payload)
               VALUES (${uuidv7()}, 'issue', ${uuidv7()}, 'issue.created', '{}'::jsonb)`,
      ).rejects.toMatchObject({ code: NOT_NULL_VIOLATION });
    } finally {
      await rawApp.end({ timeout: 5 });
    }
  });

  it('(a2) INSERT with an explicit tenant_id but no app.tenant_id → trigger rejects (42501)', async () => {
    const rawApp = postgres(urls.app, { max: 1, onnotice: () => undefined });
    try {
      await expect(
        rawApp`INSERT INTO outbox_events (id, tenant_id, aggregate_type, aggregate_id, event_type, payload)
               VALUES (${uuidv7()}, ${tenantA}, 'issue', ${uuidv7()}, 'issue.created', '{}'::jsonb)`,
      ).rejects.toMatchObject({
        code: INSUFFICIENT_PRIVILEGE,
        message: expect.stringMatching(/app\.tenant_id is not set/),
      });
    } finally {
      await rawApp.end({ timeout: 5 });
    }
  });

  it('(b) app.tenant_id = A while inserting tenant_id = B → trigger rejects (42501), no row', async () => {
    const id = uuidv7();
    let error: unknown;
    try {
      await app.tenant(tenantA, (tx) =>
        drizzleTx(tx).insert(outboxEvents).values({
          id,
          tenantId: tenantB, // sahtecilik denemesi
          aggregateType: 'issue',
          aggregateId: uuidv7(),
          eventType: 'issue.created',
          payload: {},
        }),
      );
    } catch (e) {
      error = e;
    }
    const pg = pgError(error);
    expect(pg?.code).toBe(INSUFFICIENT_PRIVILEGE);
    expect(pg?.message).toMatch(/does not match app\.tenant_id/);
    expect(await truth`SELECT 1 FROM outbox_events WHERE id = ${id}`).toEqual([]);

    // Ayrıca: published_at dolu INSERT de reddedilir (relay'i atlatma yok)
    await expect(
      app.tenant(tenantA, (tx) =>
        drizzleTx(tx).insert(outboxEvents).values({
          id: uuidv7(),
          tenantId: tenantA,
          aggregateType: 'issue',
          aggregateId: uuidv7(),
          eventType: 'issue.created',
          payload: {},
          publishedAt: clock.now(),
        }),
      ),
    ).rejects.toSatisfy((e) => /published_at must be NULL/.test(pgError(e)?.message ?? ''));
  });

  it('(c) orbit_app cannot UPDATE business columns or DELETE outbox rows (permission denied)', async () => {
    const envelope = await app.tenant(tenantA, (tx) => publishToOutbox(tx, input(), { clock }));
    const rawApp = postgres(urls.app, { max: 1, onnotice: () => undefined });
    try {
      await expect(
        rawApp`UPDATE outbox_events SET payload = '{"tampered":true}'::jsonb WHERE id = ${envelope.eventId}`,
      ).rejects.toMatchObject({
        code: INSUFFICIENT_PRIVILEGE,
        message: expect.stringMatching(/permission denied/),
      });
      await expect(
        rawApp`UPDATE outbox_events SET tenant_id = ${tenantB} WHERE id = ${envelope.eventId}`,
      ).rejects.toMatchObject({ code: INSUFFICIENT_PRIVILEGE });
      await expect(
        rawApp`UPDATE outbox_events SET event_type = 'issue.deleted' WHERE id = ${envelope.eventId}`,
      ).rejects.toMatchObject({ code: INSUFFICIENT_PRIVILEGE });
      await expect(
        rawApp`DELETE FROM outbox_events WHERE id = ${envelope.eventId}`,
      ).rejects.toMatchObject({
        code: INSUFFICIENT_PRIVILEGE,
        message: expect.stringMatching(/permission denied/),
      });

      // Tek meşru yazım: published_at (relay yolu) — sütun bazlı GRANT
      const marked = await rawApp`
        UPDATE outbox_events SET published_at = now() WHERE id = ${envelope.eventId} RETURNING id`;
      expect(marked).toHaveLength(1);
    } finally {
      await rawApp.end({ timeout: 5 });
    }

    // Satır dokunulmamış (payload/event_type/tenant aynı), sadece published_at dolu
    const [row] = await truth<
      { payload: unknown; event_type: string; tenant_id: string; published_at: string }[]
    >`
      SELECT payload, event_type, tenant_id, published_at FROM outbox_events WHERE id = ${envelope.eventId}`;
    expect(row).toMatchObject({
      payload: { summary: 'hello' },
      event_type: 'issue.created',
      tenant_id: tenantA,
    });
    expect(row?.published_at).not.toBeNull();
  });

  it('(c2) even the table owner cannot mutate business columns (trigger immutability)', async () => {
    const envelope = await app.tenant(tenantA, (tx) => publishToOutbox(tx, input(), { clock }));

    await expect(
      truth`UPDATE outbox_events SET payload = '{}'::jsonb WHERE id = ${envelope.eventId}`,
    ).rejects.toMatchObject({
      code: INSUFFICIENT_PRIVILEGE,
      message: expect.stringMatching(/immutable except published_at/),
    });
    await expect(
      truth`UPDATE outbox_events SET tenant_id = ${tenantB} WHERE id = ${envelope.eventId}`,
    ).rejects.toMatchObject({ message: expect.stringMatching(/immutable/) });
    // published_at sahibi için de serbest (replay: NULL'a çekmek migrator işi)
    await truth`UPDATE outbox_events SET published_at = now() WHERE id = ${envelope.eventId}`;
    await truth`UPDATE outbox_events SET published_at = NULL WHERE id = ${envelope.eventId}`;
  });

  it('publishToOutbox validates the contract before touching the database', async () => {
    await expect(
      app.tenant(tenantA, (tx) =>
        publishToOutbox(tx, input({ aggregateId: 'not-a-uuid' }), { clock }),
      ),
    ).rejects.toThrow(/aggregateId must be a UUID/);
    await expect(
      app.tenant(tenantA, (tx) => publishToOutbox(tx, input({ eventType: 'created' }), { clock })),
    ).rejects.toThrow(/eventType/);
  });
});

describe('outbox relay/consumer primitives (DB level)', () => {
  const urls = resolveTestDbUrls();
  const clock = new FixedClock('2026-09-13T12:00:00.000Z');
  let app: DbConnection;
  const tenant = uuidv7();
  const aggregateId = uuidv7();

  beforeAll(() => {
    app = createDb({ url: urls.app, max: 5 });
  });
  afterAll(() => app.close());

  it('claimUnpublished returns rows in (occurred_at, id) order and skips rows locked by another claimer', async () => {
    // occurred_at'ler yazılış sırasının tersi: sıra occurred_at'e göre olmalı
    const times = [
      '2026-09-13T12:00:03.000Z',
      '2026-09-13T12:00:01.000Z',
      '2026-09-13T12:00:02.000Z',
    ];
    const ids: string[] = [];
    for (const t of times) {
      const env = await app.tenant(tenant, (tx) =>
        publishToOutbox(
          tx,
          {
            aggregateType: 'issue',
            aggregateId,
            eventType: 'issue.updated',
            payload: { t },
            occurredAt: new Date(t),
          },
          { clock },
        ),
      );
      ids.push(env.eventId);
    }

    // Diğer testlerin satırları da olabilir → yalnızca bu aggregate'inkileri süz
    const mine = (rows: { aggregateId: string; payload: unknown }[]) =>
      rows.filter((r) => r.aggregateId === aggregateId).map((r) => (r.payload as { t: string }).t);

    // Claim 1 (tx A) satırları kilitler; eşzamanlı claim 2 (tx B) onları atlar → SKIP LOCKED
    let seenByB: string[] = [];
    const seenByA = await app.db.transaction(async (txA) => {
      const rowsA = await claimUnpublished(txA, 1000);
      seenByB = await app.db.transaction(async (txB) => mine(await claimUnpublished(txB, 1000)));
      const envelopes = rowsA.map(toEnvelope);
      expect(envelopes.every((e) => e.occurredAt.endsWith('Z'))).toBe(true);
      return mine(rowsA);
    });

    expect(seenByA).toEqual([
      '2026-09-13T12:00:01.000Z',
      '2026-09-13T12:00:02.000Z',
      '2026-09-13T12:00:03.000Z',
    ]);
    expect(seenByB).toEqual([]);
  });

  it('markPublished flips published_at and outboxStats reflects the backlog', async () => {
    const before = await app.db.transaction((tx) =>
      outboxStats(tx, new Date('2026-09-13T12:00:10.000Z')),
    );
    expect(before.unpublished).toBeGreaterThan(0);
    expect(before.lagMs).toBeGreaterThan(0);

    const published = await app.db.transaction(async (tx) => {
      const rows = await claimUnpublished(tx, 1000);
      const ids = rows.map((r) => r.id);
      const count = await markPublished(tx, ids, clock.now());
      expect(count).toBe(ids.length);
      return ids;
    });
    expect(published.length).toBeGreaterThan(0);

    const after = await app.db.transaction((tx) => outboxStats(tx, clock.now()));
    expect(after).toEqual({ unpublished: 0, lagMs: 0 });
    expect(await markPublished(app.db, [], clock.now())).toBe(0);
  });

  it('markProcessed refuses a key whose tenant differs from the handle before reaching the DB (A1 review sec MEDIUM-2)', async () => {
    // tek doğruluk kaynağı tutamak: anahtar başka tenant'ı söylüyorsa uygulama hattında TypeError (RLS 42501'e kalmaz)
    const key = { tenantId: uuidv7(), consumer: 'test.consumer', eventId: uuidv7() };
    await expect(app.tenant(tenant, (tx) => markProcessed(tx, key))).rejects.toThrow(
      /markProcessed: key\.tenantId/,
    );
  });

  it('markProcessed is idempotent per (tenant, consumer, event) and tenant-scoped (RLS)', async () => {
    const eventId = uuidv7();
    const key = { tenantId: tenant, consumer: 'test.consumer', eventId };

    const first = await app.tenant(tenant, (tx) => markProcessed(tx, key));
    const second = await app.tenant(tenant, (tx) => markProcessed(tx, key));
    expect(first).toBe(true);
    expect(second).toBe(false);

    // Başka consumer aynı event'i işleyebilir
    expect(await app.tenant(tenant, (tx) => markProcessed(tx, { ...key, consumer: 'other' }))).toBe(
      true,
    );

    // RLS: başka tenant'ın bağlamından satır görünmez; kendi bağlamından görünür
    const other = uuidv7();
    const fromOther = await app.tenant(other, (tx) =>
      drizzleTx(tx).select().from(processedEvents).where(eq(processedEvents.eventId, eventId)),
    );
    const fromOwn = await app.tenant(tenant, (tx) =>
      drizzleTx(tx).select().from(processedEvents).where(eq(processedEvents.eventId, eventId)),
    );
    expect(fromOther).toEqual([]);
    expect(fromOwn).toHaveLength(2);

    // Handler ile aynı tx'te: rollback olursa defter satırı da kalmaz → retry mümkün
    const rollbackId = uuidv7();
    await expect(
      app.tenant(tenant, async (tx) => {
        expect(await markProcessed(tx, { ...key, eventId: rollbackId })).toBe(true);
        throw new Error('handler failed');
      }),
    ).rejects.toThrow('handler failed');
    expect(
      await app.tenant(tenant, (tx) => markProcessed(tx, { ...key, eventId: rollbackId })),
    ).toBe(true);
  });

  it('outbox_events is readable cross-tenant by the relay (no RLS) — the documented exception', async () => {
    const [row] = await app.db
      .select({ tenants: sql<number>`count(distinct ${outboxEvents.tenantId})::int` })
      .from(outboxEvents);
    expect(row?.tenants).toBeGreaterThanOrEqual(2);
  });
});
