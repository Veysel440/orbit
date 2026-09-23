import { FixedClock, uuidv7 } from '@orbit/core';
import { describe, expect, it } from 'vitest';

import type { ApiTokenRecord, SessionRecord } from '../../src/application/ports.js';
import {
  createInMemoryIdentityRepository,
  createInMemoryStore,
  fakeTx,
} from '../../src/testing/index.js';

/**
 * BL-47: in-memory fake ile Drizzle repository AYNI sözleşmeyi vermeli — aksi hâlde unit testler
 * yarış/kısıt yollarında yalancı olur. Buradaki senaryolar `test/integration/sessions-and-tokens.test.ts`
 * (#13–#19) ile birebir aynıdır; tek fark yürütücü (fake ↔ gerçek Postgres).
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const clock = new FixedClock('2026-09-15T10:00:00.000Z');
const now = clock.now();
const before = new Date(now.getTime() - 30 * DAY_MS);
const older = new Date(before.getTime() - DAY_MS);
const newer = new Date(before.getTime() + DAY_MS);
const future = new Date(now.getTime() + 30 * DAY_MS);

function world() {
  const store = createInMemoryStore();
  const repo = createInMemoryIdentityRepository(store);
  const tenantId = uuidv7();
  return { store, repo, tenantId, tx: fakeTx(tenantId) };
}

const session = (tenantId: string, overrides: Partial<SessionRecord> = {}): SessionRecord => ({
  id: uuidv7(),
  tenantId,
  userId: uuidv7(),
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

describe('in-memory sessions.purge (Drizzle sözleşmesiyle aynı)', () => {
  it('deletes expired rows AND rows revoked before the cutoff; recently revoked and live rows survive', async () => {
    // Arrange
    const { repo, store, tenantId, tx } = world();
    const expired = session(tenantId, { expiresAt: older });
    const revokedOld = session(tenantId, { revokedAt: older });
    const revokedRecently = session(tenantId, { revokedAt: newer });
    const live = session(tenantId);
    for (const row of [expired, revokedOld, revokedRecently, live]) {
      await repo.sessions.insert(tx, row);
    }

    // Act
    const { deleted, done } = await repo.sessions.purgeBatch(tx, before, 100);
    expect(done).toBe(true);

    // Assert
    expect({ deleted, remaining: [...store.sessions.keys()].sort() }).toEqual({
      deleted: 2,
      remaining: [revokedRecently.id, live.id].sort(),
    });
  });

  it('with limit 10 drains 25 eligible rows over rounds and only the last round reports done', async () => {
    // Arrange
    const { repo, store, tenantId, tx } = world();
    for (let i = 0; i < 25; i += 1) {
      await repo.sessions.insert(tx, session(tenantId, { expiresAt: older }));
    }

    // Act — döngü çağıranda (job); burada elle döndürülür
    const rounds: Array<{ deleted: number; done: boolean }> = [];
    for (let i = 0; i < 10; i += 1) {
      const round = await repo.sessions.purgeBatch(tx, before, 10);
      rounds.push(round);
      if (round.done) break;
    }

    // Assert
    expect({
      deleted: rounds.reduce((sum, r) => sum + r.deleted, 0),
      remaining: store.sessions.size,
      done: rounds.map((r) => r.done),
    }).toEqual({ deleted: 25, remaining: 0, done: [false, false, true] });
  });

  it('counts a row that is both expired and revoked exactly once', async () => {
    // Arrange
    const { repo, store, tenantId, tx } = world();
    await repo.sessions.insert(tx, session(tenantId, { expiresAt: older, revokedAt: older }));
    await repo.sessions.insert(tx, session(tenantId, { expiresAt: older }));

    // Act
    const { deleted } = await repo.sessions.purgeBatch(tx, before, 10);

    // Assert
    expect({ deleted, remaining: store.sessions.size }).toEqual({ deleted: 1 + 1, remaining: 0 });
  });

  it("never touches another tenant's sessions", async () => {
    // Arrange
    const { repo, store, tenantId, tx } = world();
    const otherTenantId = uuidv7();
    const otherTx = fakeTx(otherTenantId);
    await repo.sessions.insert(tx, session(tenantId, { expiresAt: older }));
    const foreign = session(otherTenantId, { expiresAt: older });
    await repo.sessions.insert(otherTx, foreign);

    // Act
    const { deleted } = await repo.sessions.purgeBatch(tx, before, 10);

    // Assert
    expect({ deleted, remaining: [...store.sessions.keys()] }).toEqual({
      deleted: 1,
      remaining: [foreign.id],
    });
  });
});

describe('in-memory apiTokens.listForUser (Drizzle sözleşmesiyle aynı)', () => {
  it('returns only active tokens, newest first', async () => {
    // Arrange
    const { repo, tenantId, tx } = world();
    const userId = uuidv7();
    const at = (minutes: number) => new Date(now.getTime() - minutes * 60_000);
    const rows = [
      apiToken(tenantId, userId, { name: 'a1', createdAt: at(50) }),
      apiToken(tenantId, userId, { name: 'r2', createdAt: at(40), revokedAt: now }),
      apiToken(tenantId, userId, { name: 'a3', createdAt: at(30) }),
      apiToken(tenantId, userId, { name: 'r4', createdAt: at(20), revokedAt: now }),
      apiToken(tenantId, userId, { name: 'a5', createdAt: at(10) }),
    ];
    for (const row of rows) await repo.apiTokens.insert(tx, row);

    // Act
    const listed = await repo.apiTokens.listForUser(tx, userId);

    // Assert
    expect(listed.map((token) => token.name)).toEqual(['a5', 'a3', 'a1']);
  });
  it.each([[0], [-1], [1.5]])(
    'rejects limit %p instead of letting the caller loop forever (0 → LIMIT 0 → deleted 0 → never done)',
    async (limit) => {
      // Arrange
      const { repo, tenantId, tx } = world();
      await repo.sessions.insert(tx, session(tenantId, { expiresAt: older }));

      // Act + Assert
      await expect(repo.sessions.purgeBatch(tx, before, limit)).rejects.toMatchObject({
        code: 'VALIDATION',
      });
    },
  );
});
