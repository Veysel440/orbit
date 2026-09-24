import { uuidv7 } from '@orbit/core';
import { eq, sql } from 'drizzle-orm';
import { pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import postgres, { type Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createDb, type DbConnection } from '../../src/client.js';
import { RlsBypassRoleError, currentTenantId, drizzleTx, withTenant } from '../../src/tenant.js';
import { PROBE_TABLE, resolveTestDbUrls } from './env.js';

/**
 * Drizzle 0.45 sorgu hatalarını `DrizzleQueryError("Failed query: ...")` ile sarar; Postgres'in
 * asıl mesajı `cause` zincirindedir. RLS ihlali = "new row violates row-level security policy".
 */
function isRlsViolation(error: unknown): boolean {
  for (let e: unknown = error; e instanceof Error; e = e.cause) {
    if (/row-level security policy/.test(e.message)) return true;
  }
  return false;
}

// Probe tablosunun Drizzle tanımı (globalSetup'ta rls.sql şablonuyla kurulur).
const probe = pgTable(PROBE_TABLE, {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  note: text('note').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

describe('db.tenant() + RLS: tenant isolation', () => {
  const urls = resolveTestDbUrls();
  let app: DbConnection;
  /** BYPASSRLS — yalnızca "satır gerçekten var mı" doğrulaması için. */
  let truth: Sql;

  const tenantA = uuidv7();
  const tenantB = uuidv7();
  const rowA = { id: uuidv7(), note: 'belongs to A' };
  const rowB = { id: uuidv7(), note: 'belongs to B' };

  beforeAll(async () => {
    app = createDb({ url: urls.app, max: 5, applicationName: 'orbit-int-test' });
    truth = postgres(urls.migrator, { max: 1, onnotice: () => undefined });

    await app.tenant(tenantA, (tx) =>
      drizzleTx(tx)
        .insert(probe)
        .values({ ...rowA, tenantId: tenantA }),
    );
    await app.tenant(tenantB, (tx) =>
      drizzleTx(tx)
        .insert(probe)
        .values({ ...rowB, tenantId: tenantB }),
    );
  });

  afterAll(async () => {
    await app.close();
    await truth.end({ timeout: 5 });
  });

  it('both rows really exist (verified with the BYPASSRLS migrator role)', async () => {
    const rows = await truth<{ id: string }[]>`
      SELECT id FROM ${truth(PROBE_TABLE)} WHERE id IN (${rowA.id}, ${rowB.id}) ORDER BY id`;
    expect(rows.map((r) => r.id).sort()).toEqual([rowA.id, rowB.id].sort());
  });

  it("tenant A's client sees only tenant A's rows", async () => {
    const rows = await app.tenant(tenantA, (tx) => drizzleTx(tx).select().from(probe));

    expect(rows.map((r) => r.id)).toEqual([rowA.id]);
    expect(rows.every((r) => r.tenantId === tenantA)).toBe(true);
  });

  it("reading tenant B's row by primary key through tenant A's client → 0 rows", async () => {
    const rows = await app.tenant(tenantA, (tx) =>
      drizzleTx(tx).select().from(probe).where(eq(probe.id, rowB.id)),
    );

    expect(rows).toEqual([]);
  });

  it("UPDATE / DELETE of tenant B's row through tenant A's client affect 0 rows", async () => {
    const updated = await app.tenant(tenantA, (tx) =>
      drizzleTx(tx)
        .update(probe)
        .set({ note: 'hijacked' })
        .where(eq(probe.id, rowB.id))
        .returning(),
    );
    const deleted = await app.tenant(tenantA, (tx) =>
      drizzleTx(tx).delete(probe).where(eq(probe.id, rowB.id)).returning(),
    );

    expect(updated).toEqual([]);
    expect(deleted).toEqual([]);
    const [still] = await truth<{ note: string }[]>`
      SELECT note FROM ${truth(PROBE_TABLE)} WHERE id = ${rowB.id}`;
    expect(still?.note).toBe('belongs to B');
  });

  it("inserting a row tagged with tenant B inside tenant A's transaction is rejected (WITH CHECK)", async () => {
    await expect(
      app.tenant(tenantA, (tx) =>
        drizzleTx(tx).insert(probe).values({ id: uuidv7(), tenantId: tenantB, note: 'smuggled' }),
      ),
    ).rejects.toSatisfy(isRlsViolation);

    const rows = await truth<{ count: number }[]>`
      SELECT count(*)::int AS count FROM ${truth(PROBE_TABLE)} WHERE note = 'smuggled'`;
    expect(rows[0]?.count).toBe(0);
  });

  it('moving a row to another tenant via UPDATE is rejected (WITH CHECK)', async () => {
    await expect(
      app.tenant(tenantA, (tx) =>
        drizzleTx(tx).update(probe).set({ tenantId: tenantB }).where(eq(probe.id, rowA.id)),
      ),
    ).rejects.toSatisfy(isRlsViolation);

    const [row] = await truth<{ tenant_id: string }[]>`
      SELECT tenant_id FROM ${truth(PROBE_TABLE)} WHERE id = ${rowA.id}`;
    expect(row?.tenant_id).toBe(tenantA);
  });

  it('a connection without tenant context (plain db) sees 0 rows, not an error', async () => {
    const rows = await app.db.select().from(probe);
    expect(rows).toEqual([]);
  });

  it('an empty tenant setting also yields 0 rows (NULLIF guard, no cast error)', async () => {
    const rows = await app.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('app.tenant_id', '', true)`);
      return tx.select().from(probe);
    });
    expect(rows).toEqual([]);
  });

  it('the tenant setting does not leak out of the transaction into the pool', async () => {
    // Havuzda tek bağlantı bırakıp aynı bağlantının yeniden kullanılmasını zorluyoruz.
    const single = createDb({ url: urls.app, max: 1 });
    try {
      await single.tenant(tenantA, async (tx) => {
        expect(await currentTenantId(tx)).toBe(tenantA);
        return drizzleTx(tx).select().from(probe);
      });

      expect(await currentTenantId(single.db)).toBeNull();
      expect(await single.db.select().from(probe)).toEqual([]);
    } finally {
      await single.close();
    }
  });

  it('20 concurrent tenant transactions each see only their own row (pool safety)', async () => {
    const tenants = Array.from({ length: 20 }, () => ({ tenantId: uuidv7(), id: uuidv7() }));
    await Promise.all(
      tenants.map((t) =>
        app.tenant(t.tenantId, (tx) =>
          drizzleTx(tx)
            .insert(probe)
            .values({ id: t.id, tenantId: t.tenantId, note: 'concurrent' }),
        ),
      ),
    );

    const results = await Promise.all(
      tenants.map((t) =>
        app.tenant(t.tenantId, async (tx) => ({
          seen: await currentTenantId(tx),
          rows: await drizzleTx(tx).select().from(probe).where(eq(probe.note, 'concurrent')),
        })),
      ),
    );

    results.forEach((result, i) => {
      expect(result.seen).toBe(tenants[i]!.tenantId);
      expect(result.rows.map((r) => r.id)).toEqual([tenants[i]!.id]);
    });
  });

  it('accepts a request-context object carrying tenantId', async () => {
    const rows = await app.tenant({ tenantId: tenantB }, (tx) =>
      drizzleTx(tx).select().from(probe),
    );
    expect(rows.map((r) => r.id)).toEqual([rowB.id]);
  });

  it('rejects non-UUID tenant ids before touching the database', async () => {
    await expect(app.tenant('tenant-a', async () => 'unreachable')).rejects.toThrow(TypeError);
    await expect(app.tenant('', async () => 'unreachable')).rejects.toThrow(TypeError);
    // @ts-expect-error — runtime guard for JS callers
    await expect(app.tenant({ tenantId: undefined }, async () => 'x')).rejects.toThrow(TypeError);
  });

  it('rolls back the whole transaction when the callback throws', async () => {
    const id = uuidv7();
    await expect(
      app.tenant(tenantA, async (tx) => {
        await drizzleTx(tx).insert(probe).values({ id, tenantId: tenantA, note: 'rollback me' });
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');

    const rows = await app.tenant(tenantA, (tx) =>
      drizzleTx(tx).select().from(probe).where(eq(probe.id, id)),
    );
    expect(rows).toEqual([]);
  });

  it('refuses to run tenant transactions on a connection whose role bypasses RLS', async () => {
    const asMigrator = createDb({ url: urls.migrator, max: 1 });
    try {
      await expect(
        asMigrator.tenant(tenantA, (tx) => drizzleTx(tx).select().from(probe)),
      ).rejects.toBeInstanceOf(RlsBypassRoleError);
      await expect(withTenant(asMigrator.db, tenantA, async () => 'x')).rejects.toThrow(
        /orbit_migrator.*bypasses row level security/,
      );
    } finally {
      await asMigrator.close();
    }
  });
});
