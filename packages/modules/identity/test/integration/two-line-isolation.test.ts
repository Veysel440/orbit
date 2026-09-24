import { uuidv7 } from '@orbit/core';
import { TENANT_POLICY_EXPR, renderRlsTemplate } from '@orbit/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { ApiTokenRecord, SessionRecord } from '../../src/application/ports.js';
import { createHarness, type Harness } from './harness.js';

/**
 * BL-54 / K-03 — tenant izolasyonu İKİ bağımsız hat: (1) RLS (`tenant_isolation`), (2) repository'nin açık
 * `tenant_id` filtresi (`forTenant(T, tx)`; tenant id opak `TenantTx` tutamağından). İkinci hattı kanıtlamak için
 * birinci hat test DB'sinde GEÇİCİ olarak düşürülür: migrator (tablo sahibi) `ALTER POLICY tenant_isolation …
 * USING (true) WITH CHECK (true)`; `afterAll` kanonik ifadeyi (rls.sql → renderRlsTemplate) geri yazar.
 *
 * DB izolasyonu: paylaşılan `orbit_test_identity` kullanılır. Gerekçe: `vitest.int.config.ts` `fileParallelism: false`
 * (dosyalar sıralı; bu DB'yi başka paket kullanmaz) — `sessions-and-tokens.test.ts #14`'teki geçici trigger ile aynı
 * varsayım. Çökme durumunda global-setup DB'yi her koşuda sıfırdan kurar.
 *
 * Senaryo: saldırgan tenant A'nın tutamağıyla, kurban tenant B'nin kimlik bilgisi/id'leri. Her test kendi A/B
 * tenant'larını üretir. `h.truth` (BYPASSRLS) yalnızca "B satırı değişmedi mi" doğrulaması içindir.
 */

const IDENTITY_TENANT_TABLES = [
  'tenant_members',
  'groups',
  'group_members',
  'sessions',
  'api_tokens',
] as const;

const template = renderRlsTemplate('x');
const CANONICAL_USING = /^\s*USING\s+\((.+)\)\s*$/m.exec(template)?.[1];
const CANONICAL_CHECK = /^\s*WITH CHECK\s+\((.+)\);\s*$/m.exec(template)?.[1];

let h: Harness;

beforeAll(async () => {
  h = await createHarness();
});

afterAll(async () => {
  await h.close();
});

interface Victim {
  tenantId: string;
  userId: string;
  sessionId: string;
  sessionHash: string;
  tokenHash: string;
  groupId: string;
}

/** Kurban tenant B: admin üye + oturum + API token + grup (hepsi orbit_app, db.tenant(B) içinde). */
async function seedVictim(): Promise<Victim> {
  const b = await h.createTenant();
  const now = h.clock.now();
  const session: SessionRecord = {
    id: uuidv7(),
    tenantId: b.tenantId,
    userId: b.adminUserId,
    secretHash: `session-hash-${uuidv7()}`,
    method: 'dev',
    ip: null,
    userAgent: 'vitest',
    createdAt: now,
    lastSeenAt: now,
    expiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1000),
    revokedAt: null,
    revokeReason: null,
  };
  const token: ApiTokenRecord = {
    id: uuidv7(),
    tenantId: b.tenantId,
    userId: b.adminUserId,
    name: 'ci',
    secretHash: `token-hash-${uuidv7()}`,
    tokenPrefix: 'orbt_0123456',
    scopes: ['read'],
    createdBy: b.adminUserId,
    createdAt: now,
    lastUsedAt: null,
    expiresAt: null,
    revokedAt: null,
  };
  const groupId = uuidv7();
  const repo = h.identity.deps.repo;
  await h.db.tenant(b.tenantId, async (tx) => {
    await repo.sessions.insert(tx, session);
    await repo.apiTokens.insert(tx, token);
    await repo.groups.insert(tx, {
      id: groupId,
      tenantId: b.tenantId,
      name: `grp-${groupId.slice(-6)}`,
      description: null,
      createdAt: now,
      updatedAt: now,
    });
  });
  return {
    tenantId: b.tenantId,
    userId: b.adminUserId,
    sessionId: session.id,
    sessionHash: session.secretHash,
    tokenHash: token.secretHash,
    groupId,
  };
}

/** Saldırgan tenant A + kurban B; `asA` A'nın tutamağıyla repository çağırır. */
async function attackerAndVictim() {
  const a = await h.createTenant();
  const victim = await seedVictim();
  const repo = h.identity.deps.repo;
  const asA = <T>(fn: (tx: Parameters<Parameters<Harness['db']['tenant']>[1]>[0]) => Promise<T>) =>
    h.db.tenant(a.tenantId, fn);
  return { a, victim, repo, asA };
}

const memberStatus = async (tenantId: string, userId: string): Promise<string | undefined> => {
  const [row] = await h.truth<{ status: string }[]>`
    SELECT status FROM tenant_members WHERE tenant_id = ${tenantId} AND user_id = ${userId}`;
  return row?.status;
};

const sessionRevokedAt = async (sessionId: string): Promise<Date | null | undefined> => {
  const [row] = await h.truth<{ revoked_at: Date | null }[]>`
    SELECT revoked_at FROM sessions WHERE id = ${sessionId}`;
  return row?.revoked_at;
};

/** Aynı senaryolar iki koşulda: RLS açık (bugün yeşil) ve RLS düşük (ikinci hat; bugün KIRMIZI). */
function crossTenantScenarios(): void {
  it("sessions.findForAuth with A's handle and B's session secret hash → null", async () => {
    // Arrange
    const { victim, repo, asA } = await attackerAndVictim();

    // Act
    const found = await asA((tx) => repo.sessions.findForAuth(tx, victim.sessionHash));

    // Assert
    expect(found).toBeNull();
  });

  it("apiTokens.findForAuth with A's handle and B's token secret hash → null", async () => {
    // Arrange
    const { victim, repo, asA } = await attackerAndVictim();

    // Act
    const found = await asA((tx) => repo.apiTokens.findForAuth(tx, victim.tokenHash));

    // Assert
    expect(found).toBeNull();
  });

  it("members.find with A's handle and B's member user id → null", async () => {
    // Arrange
    const { victim, repo, asA } = await attackerAndVictim();

    // Act
    const found = await asA((tx) => repo.members.find(tx, victim.userId));

    // Assert
    expect(found).toBeNull();
  });

  it("groups.findById with A's handle and B's group id → null", async () => {
    // Arrange
    const { victim, repo, asA } = await attackerAndVictim();

    // Act
    const found = await asA((tx) => repo.groups.findById(tx, victim.groupId));

    // Assert
    expect(found).toBeNull();
  });

  it("members.update with A's handle on B's member → null and B's row is unchanged (migrator truth)", async () => {
    // Arrange
    const { victim, repo, asA } = await attackerAndVictim();
    const before = await memberStatus(victim.tenantId, victim.userId);

    // Act
    const updated = await asA((tx) =>
      repo.members.update(tx, victim.userId, { status: 'suspended', updatedAt: h.clock.now() }),
    );

    // Assert
    expect(before).not.toBe('suspended');
    expect({
      updated,
      status: await memberStatus(victim.tenantId, victim.userId),
    }).toEqual({ updated: null, status: before });
  });

  it("sessions.revoke with A's handle on B's session → false and B's session stays live (migrator truth)", async () => {
    // Arrange
    const { victim, repo, asA } = await attackerAndVictim();

    // Act
    const revoked = await asA((tx) =>
      repo.sessions.revoke(tx, victim.sessionId, 'admin', h.clock.now()),
    );

    // Assert
    expect({ revoked, revokedAt: await sessionRevokedAt(victim.sessionId) }).toEqual({
      revoked: false,
      revokedAt: null,
    });
  });

  it("tenants.update with A's handle on B's tenant row → null and B's name is unchanged (global table: the handle is the only line)", async () => {
    // Arrange — `tenants` RLS'siz (ADR-0002 §1): yazım yalnızca tutamağın tenant'ına bağlanarak korunur (A1 review)
    const { victim, repo, asA } = await attackerAndVictim();
    const nameOf = async (): Promise<string | undefined> =>
      (await h.truth<{ name: string }[]>`SELECT name FROM tenants WHERE id = ${victim.tenantId}`)[0]
        ?.name;
    const before = await nameOf();

    // Act
    const updated = await asA((tx) =>
      repo.tenants.update(tx, victim.tenantId, { name: 'hijacked', updatedAt: h.clock.now() }),
    );

    // Assert
    expect({ updated, name: await nameOf() }).toEqual({ updated: null, name: before });
  });
}

describe('identity repository cross-tenant access — control: RLS line intact (first line alone)', () => {
  crossTenantScenarios();
});

describe('identity repository cross-tenant access — RLS line dropped: the repository tenant filter alone must isolate (BL-54)', () => {
  beforeAll(async () => {
    expect([CANONICAL_USING, CANONICAL_CHECK]).toEqual([expect.any(String), expect.any(String)]);
    for (const table of IDENTITY_TENANT_TABLES) {
      await h.truth.unsafe(
        `ALTER POLICY tenant_isolation ON ${table} USING (true) WITH CHECK (true)`,
      );
    }
  });

  afterAll(async () => {
    for (const table of IDENTITY_TENANT_TABLES) {
      await h.truth.unsafe(
        `ALTER POLICY tenant_isolation ON ${table} USING (${CANONICAL_USING}) WITH CHECK (${CANONICAL_CHECK})`,
      );
    }
    // Geri yükleme doğrulaması: sonraki dosyalar kanonik policy ile koşmalı
    const restored = await h.truth<{ tablename: string; qual: string; with_check: string }[]>`
      SELECT tablename, qual, with_check FROM pg_policies
      WHERE policyname = 'tenant_isolation' AND tablename IN ${h.truth(IDENTITY_TENANT_TABLES)}`;
    expect(
      restored.filter((p) => p.qual !== TENANT_POLICY_EXPR || p.with_check !== TENANT_POLICY_EXPR),
    ).toEqual([]);
  });

  crossTenantScenarios();
});
