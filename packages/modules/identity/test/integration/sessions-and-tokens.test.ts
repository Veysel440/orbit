import { uuidv7 } from '@orbit/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { ApiTokenRecord, SessionRecord } from '../../src/application/ports.js';
import { commandCtx } from '../../src/index.js';
import { createHarness, type Harness } from './harness.js';

/**
 * G2-a davranış sözleşmesi — BL-49 (`sessions.purge` döngüsü + iptal dalı) ve BL-48
 * (`apiTokens.listForUser` yalnızca aktif token). Hepsi `orbit_app` rolüyle, `db.tenant()` içinde
 * (RLS aktif); `h.truth` yalnızca doğrulama ve test-yerel DDL içindir.
 *
 * `identity.test.ts:#12` purge testine dokunulmaz: buradaki testler kendi tenant'larını üretir,
 * iş kendi tenant'ıyla sınırlı `repo.sessions.purge` üzerinden ölçülür.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

describe('identity sessions purge + api token listing (real Postgres)', () => {
  let h: Harness;
  /** Sabit saatten türetilen sınırlar (FixedClock 2026-09-15T10:00:00Z). */
  let now: Date;
  let before: Date;
  let older: Date;
  let newer: Date;
  let future: Date;

  beforeAll(async () => {
    h = await createHarness();
    now = h.clock.now();
    before = new Date(now.getTime() - 30 * DAY_MS);
    older = new Date(before.getTime() - DAY_MS);
    newer = new Date(before.getTime() + DAY_MS);
    future = new Date(now.getTime() + 30 * DAY_MS);
  });

  afterAll(() => h.close());

  const session = (
    tenantId: string,
    userId: string,
    overrides: Partial<SessionRecord> = {},
  ): SessionRecord => ({
    id: uuidv7(),
    tenantId,
    userId,
    secretHash: `hash-${uuidv7()}`,
    method: 'dev',
    ip: null,
    userAgent: 'vitest',
    createdAt: older,
    lastSeenAt: older,
    expiresAt: future,
    revokedAt: null,
    revokeReason: null,
    ...overrides,
  });

  const insertSessions = (tenantId: string, rows: SessionRecord[]) =>
    h.db.tenant(tenantId, async (tx) => {
      for (const row of rows) await h.identity.deps.repo.sessions.insert(tx, row);
    });

  /** Job'un yaptığını yapar: tur başına ayrı tx, `done` gelene kadar (BL-49). */
  const purge = async (tenantId: string, limit = 1000) => {
    let deleted = 0;
    for (let round = 0; round < 100; round += 1) {
      const result = await purgeRound(tenantId, limit);
      deleted += result.deleted;
      if (result.done) break;
    }
    return deleted;
  };

  const purgeRound = (tenantId: string, limit: number) =>
    h.db.tenant(tenantId, (tx) => h.identity.deps.repo.sessions.purgeBatch(tx, before, limit));

  const remainingIds = async (tenantId: string) => {
    const rows = await h.truth<{ id: string }[]>`
      SELECT id FROM sessions WHERE tenant_id = ${tenantId} ORDER BY id`;
    return rows.map((r) => r.id);
  };

  it('#13 purge deletes expired rows AND rows revoked before the cutoff; recently revoked and live rows survive', async () => {
    // Arrange
    const t = await h.createTenant();
    const expired = session(t.tenantId, t.adminUserId, { expiresAt: older });
    const revokedOld = session(t.tenantId, t.adminUserId, { revokedAt: older });
    const revokedRecently = session(t.tenantId, t.adminUserId, { revokedAt: newer });
    const expiringSoon = session(t.tenantId, t.adminUserId, { expiresAt: newer });
    const live = session(t.tenantId, t.adminUserId);
    await insertSessions(t.tenantId, [expired, revokedOld, revokedRecently, expiringSoon, live]);

    // Act
    const deleted = await purge(t.tenantId);

    // Assert
    expect({ deleted, remaining: await remainingIds(t.tenantId) }).toEqual({
      deleted: 2,
      remaining: [revokedRecently.id, expiringSoon.id, live.id].sort(),
    });
  });

  it('#14 the purge job clears 25 eligible rows with batchSize 10 in bounded statements, one transaction per round', async () => {
    // Arrange: ifade sayacı — "sınırlı döngü" yalnızca DELETE ifadesi sayısıyla gözlenebilir (BL-49)
    const t = await h.createTenant();
    await insertSessions(
      t.tenantId,
      Array.from({ length: 25 }, () => session(t.tenantId, t.adminUserId, { expiresAt: older })),
    );
    // NOT: bu test paylaşılan `sessions` tablosuna DDL (trigger) koyar → `vitest.int.config.ts` `fileParallelism: false`
    // varsayımına bağlıdır; trigger `finally` içinde düşürülür (çökmede global-setup DB'yi yeniden yaratır).
    await h.truth`CREATE TABLE purge_stmt_log (at timestamptz NOT NULL DEFAULT clock_timestamp())`;
    await h.truth`GRANT INSERT ON purge_stmt_log TO orbit_app`;
    await h.truth.unsafe(
      `CREATE FUNCTION purge_stmt_log_fn() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN INSERT INTO purge_stmt_log DEFAULT VALUES; RETURN NULL; END $$`,
    );
    await h.truth.unsafe(
      `CREATE TRIGGER purge_stmt_count AFTER DELETE ON sessions
         FOR EACH STATEMENT EXECUTE FUNCTION purge_stmt_log_fn()`,
    );

    // Act — job tenant tenant dolaşır; döngü ve tx sınırı ONDA
    let deleted: number;
    let statements: number;
    try {
      const result = await h.identity.jobs.purgeExpiredSessions(h.db, { batchSize: 10 });
      deleted = result.deleted;
      const [counted] = await h.truth<
        { count: number }[]
      >`SELECT count(*)::int AS count FROM purge_stmt_log`;
      statements = counted?.count ?? 0;
    } finally {
      await h.truth.unsafe('DROP TRIGGER purge_stmt_count ON sessions');
      await h.truth.unsafe('DROP FUNCTION purge_stmt_log_fn()');
      await h.truth.unsafe('DROP TABLE purge_stmt_log');
    }

    // Assert — job tüm tenant'ları süpürdüğü için bu tenant'ın 25'i alt sınır
    expect(await remainingIds(t.tenantId)).toEqual([]);
    expect(deleted).toBeGreaterThanOrEqual(25);
    // 25 satır / 10'luk tur: expires dalı 3 ifade (10+10+5) + son turda iptal dalı → en az 3
    expect(statements).toBeGreaterThanOrEqual(3);
  });

  it('#15 a row that is both expired and revoked is counted exactly once', async () => {
    // Arrange
    const t = await h.createTenant();
    const both = session(t.tenantId, t.adminUserId, { expiresAt: older, revokedAt: older });
    const expiredOnly = [
      session(t.tenantId, t.adminUserId, { expiresAt: older }),
      session(t.tenantId, t.adminUserId, { expiresAt: older }),
    ];
    await insertSessions(t.tenantId, [both, ...expiredOnly]);

    // Act
    const deleted = await purge(t.tenantId, 10);

    // Assert
    expect({ deleted, remaining: await remainingIds(t.tenantId) }).toEqual({
      deleted: 3,
      remaining: [],
    });
  });

  it("#16 purge never touches another tenant's sessions and never counts them", async () => {
    // Arrange
    const a = await h.createTenant();
    const b = await h.createTenant();
    const rowsOfB = [
      session(b.tenantId, b.adminUserId, { expiresAt: older }),
      session(b.tenantId, b.adminUserId, { revokedAt: older }),
    ];
    await insertSessions(a.tenantId, [session(a.tenantId, a.adminUserId, { expiresAt: older })]);
    await insertSessions(b.tenantId, rowsOfB);

    // Act
    const deleted = await purge(a.tenantId, 10);

    // Assert
    expect({ deleted, remainingInB: await remainingIds(b.tenantId) }).toEqual({
      deleted: 1,
      remainingInB: rowsOfB.map((r) => r.id).sort(),
    });
  });

  it('#17 purgeExpiredSessions job reports exactly the number of rows it removed across active tenants', async () => {
    // Arrange
    const t = await h.createTenant();
    await insertSessions(t.tenantId, [
      session(t.tenantId, t.adminUserId, { expiresAt: older }),
      session(t.tenantId, t.adminUserId, { revokedAt: older }),
      session(t.tenantId, t.adminUserId),
    ]);
    const eligible = async () => {
      const [row] = await h.truth<{ count: number }[]>`
        SELECT count(*)::int AS count
        FROM sessions s JOIN tenants t ON t.id = s.tenant_id AND t.deleted_at IS NULL
        WHERE s.expires_at < ${before} OR (s.revoked_at IS NOT NULL AND s.revoked_at < ${before})`;
      return row?.count ?? 0;
    };
    const eligibleBefore = await eligible();

    // Act
    const result = await h.identity.jobs.purgeExpiredSessions(h.db);

    // Assert
    expect({ deleted: result.deleted, left: await eligible() }).toEqual({
      deleted: eligibleBefore,
      left: 0,
    });
  });

  // ---------- BL-48 ----------

  const apiToken = (
    tenantId: string,
    userId: string,
    overrides: Partial<ApiTokenRecord> = {},
  ): ApiTokenRecord => ({
    id: uuidv7(),
    tenantId,
    userId,
    name: 'token',
    secretHash: `hash-${uuidv7()}`,
    tokenPrefix: 'orbt_0000000',
    scopes: ['read'],
    createdBy: userId,
    createdAt: now,
    lastUsedAt: null,
    expiresAt: null,
    revokedAt: null,
    ...overrides,
  });

  const insertTokens = (tenantId: string, rows: ApiTokenRecord[]) =>
    h.db.tenant(tenantId, async (tx) => {
      for (const row of rows) await h.identity.deps.repo.apiTokens.insert(tx, row);
    });

  it('#18 listForUser returns only active tokens, newest first', async () => {
    // Arrange: t1 en eski … t5 en yeni; t2 ve t4 iptal edilmiş
    const t = await h.createTenant();
    const at = (minutes: number) => new Date(now.getTime() - minutes * 60_000);
    const t1 = apiToken(t.tenantId, t.adminUserId, { name: 'a1', createdAt: at(50) });
    const t2 = apiToken(t.tenantId, t.adminUserId, {
      name: 'r2',
      createdAt: at(40),
      revokedAt: now,
    });
    const t3 = apiToken(t.tenantId, t.adminUserId, { name: 'a3', createdAt: at(30) });
    const t4 = apiToken(t.tenantId, t.adminUserId, {
      name: 'r4',
      createdAt: at(20),
      revokedAt: now,
    });
    const t5 = apiToken(t.tenantId, t.adminUserId, { name: 'a5', createdAt: at(10) });
    await insertTokens(t.tenantId, [t1, t2, t3, t4, t5]);

    // Act
    const listed = await h.db.tenant(t.tenantId, (tx) =>
      h.identity.deps.repo.apiTokens.listForUser(tx, t.adminUserId),
    );

    // Assert
    expect(listed.map((token) => token.name)).toEqual(['a5', 'a3', 'a1']);
  });

  it("#19 listForUser does not leak another member's tokens", async () => {
    // Arrange
    const t = await h.createTenant();
    const admin = {
      tenantId: t.tenantId,
      tenantSlug: t.slug,
      requestId: uuidv7(),
      actor: { userId: t.adminUserId, kind: 'user' as const },
      membership: { status: 'active' as const, isTenantAdmin: true },
    };
    const bob = await h.db.tenant(t.tenantId, (tx) =>
      h.identity.members.invite(commandCtx(admin, tx), { email: `bob-${t.slug}@example.test` }),
    );
    await insertTokens(t.tenantId, [
      apiToken(t.tenantId, t.adminUserId, { name: 'admin-token' }),
      apiToken(t.tenantId, bob.user.id, { name: 'bob-token' }),
    ]);

    // Act
    const listed = await h.db.tenant(t.tenantId, (tx) =>
      h.identity.deps.repo.apiTokens.listForUser(tx, bob.user.id),
    );

    // Assert
    expect(listed.map((token) => token.name)).toEqual(['bob-token']);
  });

  it('#20 rejects a batchSize that would never terminate (0 -> LIMIT 0 -> count 0) before opening the delete loop', async () => {
    // Arrange
    const t = await h.createTenant();
    const userId = t.adminUserId;
    await insertSessions(t.tenantId, [session(t.tenantId, userId, { expiresAt: older })]);

    // Act + Assert
    await expect(purgeRound(t.tenantId, 0)).rejects.toMatchObject({
      code: 'VALIDATION',
    });
    expect(await remainingIds(t.tenantId)).toHaveLength(1);
  });
});
