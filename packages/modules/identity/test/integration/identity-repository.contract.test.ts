import { randomBytes } from 'node:crypto';

import { FixedClock, uuidv7 } from '@orbit/core';
import { drizzleTx, type TenantTx } from '@orbit/db';
import {
  describePostgresOnly,
  runRepositoryContract,
  type ContractRunner,
} from '@orbit/db/testing/contract';
import { sql } from 'drizzle-orm';
import type { Sql } from 'postgres';
import { afterAll, beforeAll, expect } from 'vitest';

import type { IdentityLink } from '../../src/application/ports.js';
import { createDrizzleIdentityRepository } from '../../src/infrastructure/drizzle-repository.js';
import {
  NOW,
  apiTokenRecord,
  contractNamespace,
  identityRepositoryContract,
  membershipRecord,
  seedApiTokens,
  seedGroup,
  seedMember,
  seedSessions,
  seedTenant,
  seedUser,
  sessionRecord,
  type IdentityContractEnv,
} from '../contract/identity-repository.contract.js';
import { createHarness, type Harness } from './harness.js';

/**
 * BL-47: sözleşme takımı Drizzle repository'ye karşı — `orbit_app` rolü, `db.tenant()` (RLS + GUC), senaryo başına
 * yeni tenant. `postgres-only` blok fake'in taklit etmediği DB garantileri: CASCADE ve RLS çapraz tenant.
 * `h.truth` (migrator, BYPASSRLS) yalnızca "satır gerçekten ne durumda" doğrulaması ve teardown içindir.
 */

let h: Harness;
const repo = createDrizzleIdentityRepository();
const LATER = new Date(NOW.getTime() + 60 * 60 * 1000);

beforeAll(async () => {
  h = await createHarness();
});

afterAll(() => h.close());

async function setup(): Promise<IdentityContractEnv> {
  const tenantId = uuidv7();
  return {
    impl: 'postgres',
    repo,
    tenantId,
    global: h.db.db,
    inTenant: <T>(fn: (tx: TenantTx) => Promise<T>, id?: string) => h.db.tenant(id ?? tenantId, fn),
  };
}

/**
 * Senaryonun isim alanını siler (global tablolar paylaşımlı): tenant_members → CASCADE sessions/api_tokens/
 * group_members; groups; tenants; users (→ CASCADE user_identities). `orbit_app`'in global tablolarda DELETE hakkı
 * yok, bu yüzden migrator.
 */
async function teardown(env: IdentityContractEnv): Promise<void> {
  const ns = contractNamespace(env.tenantId);
  await h.truth.begin(async (sql) => {
    const tenants = await sql<
      { id: string }[]
    >`SELECT id FROM tenants WHERE slug LIKE ${`${ns}-%`}`;
    const ids = tenants.map((t) => t.id);
    if (ids.length > 0) {
      await sql`DELETE FROM tenant_members WHERE tenant_id IN ${sql(ids)}`;
      await sql`DELETE FROM groups WHERE tenant_id IN ${sql(ids)}`;
      await sql`DELETE FROM tenants WHERE id IN ${sql(ids)}`;
    }
    await sql`DELETE FROM users WHERE email LIKE ${`%@${ns}.test`}`;
  });
}

const runner: ContractRunner<IdentityContractEnv> = { impl: 'postgres', setup, teardown };

runRepositoryContract(identityRepositoryContract, runner);

/** Bir üyenin bağımlı satırları (BYPASSRLS gerçek durum). */
async function dependentRows(truth: Sql, tenantId: string, userId: string) {
  const [row] = await truth<{ sessions: number; apiTokens: number; groupMembers: number }[]>`
    SELECT
      (SELECT count(*)::int FROM sessions      WHERE tenant_id = ${tenantId} AND user_id = ${userId}) AS "sessions",
      (SELECT count(*)::int FROM api_tokens    WHERE tenant_id = ${tenantId} AND user_id = ${userId}) AS "apiTokens",
      (SELECT count(*)::int FROM group_members WHERE tenant_id = ${tenantId} AND user_id = ${userId}) AS "groupMembers"`;
  return row;
}

/**
 * `group_members` üzerindeki sıralı + index tarama sayacı. `pg_stat_xact_*` bu BACKEND'in henüz boşaltılmamış sayaçlarını
 * okur — önceki tx'lerden değer taşıyabilir (PG 16'da ölçüldü, A7a db review) → yalnızca AYNI tx içindeki önce/sonra farkı
 * anlamlıdır; paralel bağlantıların taramaları karışmaz. `::regclass` tablo yoksa sessiz 0 yerine hata verir.
 */
async function groupMembersScans(tx: TenantTx): Promise<number> {
  const rows = await drizzleTx(tx).execute<{ scans: number }>(
    sql`SELECT (coalesce(seq_scan, 0) + coalesce(idx_scan, 0))::int AS scans
          FROM pg_stat_xact_user_tables WHERE relid = 'group_members'::regclass`,
  );
  const [row] = rows;
  if (!row) throw new Error('pg_stat_xact_user_tables: group_members satırı yok');
  return row.scans;
}

/** `users` üzerindeki tarama sayacı — `groupMembersScans` ile aynı kalıp (aynı tx içi fark). */
async function usersScans(tx: TenantTx): Promise<number> {
  const rows = await drizzleTx(tx).execute<{ scans: number }>(
    sql`SELECT (coalesce(seq_scan, 0) + coalesce(idx_scan, 0))::int AS scans
          FROM pg_stat_xact_user_tables WHERE relid = 'users'::regclass`,
  );
  const [row] = rows;
  if (!row) throw new Error('pg_stat_xact_user_tables: users satırı yok');
  return row.scans;
}

/** DB sunucu saati (`clock_timestamp()`, ifade anı) — migrator bağlantısından; aynı sunucu saati. */
async function dbClock(): Promise<Date> {
  const [row] = await h.truth<{ at: Date }[]>`SELECT clock_timestamp() AS at`;
  if (!row) throw new Error('clock_timestamp() satır döndürmedi');
  return row.at;
}

describePostgresOnly('identity repository', runner, (itEnv) => {
  // ---------- A7b · BL-52: toplu üyelik okuması users'a dokunmaz ----------

  itEnv(
    'members.states does not scan users at all, while members.find in the same tx does (positive control)',
    async (env) => {
      // Arrange
      await seedTenant(env);
      const alice = await seedMember(env, 'alice');
      const bob = await seedMember(env, 'bob');

      // Act
      const measured = await env.inTenant(async (tx) => {
        const before = await usersScans(tx);
        const rows = await repo.members.states(tx, [alice.id, bob.id]);
        const afterStates = await usersScans(tx);
        await repo.members.find(tx, alice.id);
        const afterFind = await usersScans(tx);
        return {
          rows: rows.length,
          statesScans: afterStates - before,
          findScans: afterFind - afterStates,
        };
      });

      // Assert — önce pozitif kontrol
      expect(measured.findScans).toBeGreaterThan(0);
      expect({ rows: measured.rows, statesScans: measured.statesScans }).toEqual({
        rows: 2,
        statesScans: 0,
      });
    },
  );

  // ---------- A7b · S2: üyelik created_at'i DB saatinden (uygulama saati kaymış olsa da) ----------

  itEnv(
    'members.insert stamps created_at with the DB clock (between clock_timestamp() before and after), ignoring an application clock fixed at 2000-01-01',
    async (env) => {
      // Arrange — uygulama saati 26 yıl geride: created_at buradan gelirse aralığın dışında kalır
      await seedTenant(env);
      const user = await seedUser(env, 'alice');
      const appNow = new FixedClock('2000-01-01T00:00:00.000Z').now();
      const membership = membershipRecord(env.tenantId, user.id, {
        invitedAt: appNow,
        joinedAt: appNow,
        createdAt: appNow,
        updatedAt: appNow,
      });

      // Act
      const before = await dbClock();
      await env.inTenant((tx) => repo.members.insert(tx, membership));
      const after = await dbClock();

      // Assert
      const [row] = await h.truth<{ created_at: Date }[]>`
        SELECT created_at FROM tenant_members WHERE tenant_id = ${env.tenantId} AND user_id = ${user.id}`;
      const createdAt = row?.created_at.getTime() ?? Number.NaN;
      expect({
        notAppClock: createdAt !== appNow.getTime(),
        withinDbClock: createdAt >= before.getTime() && createdAt <= after.getTime(),
      }).toEqual({ notAppClock: true, withinDbClock: true });
    },
  );

  // ---------- BL-53 (K-17): liste sayfası üye tablosuna dokunmaz (maliyet Σ üye değil) ----------

  itEnv(
    'groups.list (limit 51) does not scan group_members at all, while memberCount in the same tx does (positive control)',
    async (env) => {
      // Arrange — üç grup, ikisi üyeli; tohumlama orbit_app + RLS (repo yazma metotları)
      await seedTenant(env);
      const alice = await seedMember(env, 'alice');
      const bob = await seedMember(env, 'bob');
      const backend = await seedGroup(env, 'Backend');
      const frontend = await seedGroup(env, 'Frontend');
      await seedGroup(env, 'Ops');
      await env.inTenant(async (tx) => {
        await repo.groups.addMembers(tx, backend.id, [alice.id, bob.id], null, NOW);
        await repo.groups.addMembers(tx, frontend.id, [alice.id], null, NOW);
      });

      // Act — tek tx: list öncesi/sonrası sayaç farkı; ardından memberCount farkı (sayaç gerçekten artıyor mu)
      const measured = await env.inTenant(async (tx) => {
        const before = await groupMembersScans(tx);
        const listed = await repo.groups.list(tx, { limit: 51 });
        const afterList = await groupMembersScans(tx);
        await repo.groups.memberCount(tx, backend.id);
        const afterCount = await groupMembersScans(tx);
        return {
          listed: listed.length,
          listScans: afterList - before,
          countScans: afterCount - afterList,
        };
      });

      // Assert — önce pozitif kontrol: 0'ın "sayaç işlemiyor"dan gelmediğini gösterir
      expect(measured.countScans).toBeGreaterThan(0);
      expect({ listed: measured.listed, listScans: measured.listScans }).toEqual({
        listed: 3,
        listScans: 0,
      });
    },
  );

  // ---------- BL-158: (issuer, subject) sınırı btree UNIQUE içinde ----------

  itEnv(
    'users.insertLink at the claim bounds (issuer 2048 bytes + subject 255 bytes, incompressible) is stored and found via UNIQUE (issuer, subject)',
    async (env) => {
      // Arrange — sıkıştırılamaz içerik: TOAST sıkıştırması btree satır sınırını (≈2704 B) gizlemesin
      await seedTenant(env);
      const user = await seedUser(env, 'alice');
      const issuerPrefix = 'https://';
      const issuer = `${issuerPrefix}${randomBytes(2048)
        .toString('base64url')
        .slice(0, 2048 - issuerPrefix.length)}`;
      const subject = randomBytes(255).toString('base64url').slice(0, 255);
      const link: IdentityLink = {
        id: uuidv7(),
        userId: user.id,
        issuer,
        subject,
        email: user.email,
        lastLoginAt: NOW,
        createdAt: NOW,
      };

      // Act
      await env.inTenant((tx) => repo.users.insertLink(tx, link));

      // Assert
      expect({
        issuerBytes: Buffer.byteLength(issuer, 'utf8'),
        subjectBytes: Buffer.byteLength(subject, 'utf8'),
        found: await repo.users.findLink(env.global, issuer, subject),
      }).toEqual({ issuerBytes: 2048, subjectBytes: 255, found: link });
    },
  );

  // ---------- CASCADE ----------

  itEnv(
    "members.delete cascades to that member's sessions, api tokens and group memberships only",
    async (env) => {
      // Arrange
      await seedTenant(env);
      const alice = await seedMember(env, 'alice');
      const bob = await seedMember(env, 'bob');
      const group = await seedGroup(env, 'Backend');
      await env.inTenant((tx) =>
        repo.groups.addMembers(tx, group.id, [alice.id, bob.id], null, NOW),
      );
      await seedSessions(env, [
        sessionRecord(env.tenantId, alice.id),
        sessionRecord(env.tenantId, bob.id),
      ]);
      await seedApiTokens(env, [
        apiTokenRecord(env.tenantId, alice.id),
        apiTokenRecord(env.tenantId, bob.id),
      ]);

      // Act
      const deleted = await env.inTenant((tx) => repo.members.delete(tx, alice.id));

      // Assert
      expect({
        deleted,
        alice: await dependentRows(h.truth, env.tenantId, alice.id),
        bob: await dependentRows(h.truth, env.tenantId, bob.id),
      }).toEqual({
        deleted: true,
        alice: { sessions: 0, apiTokens: 0, groupMembers: 0 },
        bob: { sessions: 1, apiTokens: 1, groupMembers: 1 },
      });
    },
  );

  itEnv(
    "groups.delete cascades to that group's group_members only and keeps the memberships",
    async (env) => {
      // Arrange
      await seedTenant(env);
      const alice = await seedMember(env, 'alice');
      const bob = await seedMember(env, 'bob');
      const backend = await seedGroup(env, 'Backend');
      const frontend = await seedGroup(env, 'Frontend');
      await env.inTenant(async (tx) => {
        await repo.groups.addMembers(tx, backend.id, [alice.id, bob.id], null, NOW);
        await repo.groups.addMembers(tx, frontend.id, [alice.id], null, NOW);
      });

      // Act
      const deleted = await env.inTenant((tx) => repo.groups.delete(tx, backend.id));

      // Assert
      const rows = await h.truth<{ group_id: string; user_id: string }[]>`
      SELECT group_id, user_id FROM group_members WHERE tenant_id = ${env.tenantId}`;
      const [members] = await h.truth<{ count: number }[]>`
      SELECT count(*)::int AS count FROM tenant_members WHERE tenant_id = ${env.tenantId}`;
      expect({ deleted, groupMembers: rows, tenantMembers: members?.count }).toEqual({
        deleted: true,
        groupMembers: [{ group_id: frontend.id, user_id: alice.id }],
        tenantMembers: 2,
      });
    },
  );

  // ---------- RLS çapraz tenant (B tutamağı, A satırı) ----------

  itEnv(
    "tenant B's handle cannot update tenant A's member (null) and the row is unchanged",
    async (env) => {
      // Arrange
      const tenantB = uuidv7();
      await seedTenant(env);
      await seedTenant(env, tenantB, 'b');
      const alice = await seedMember(env, 'alice');

      // Act
      const updated = await env.inTenant(
        (tx) =>
          repo.members.update(tx, alice.id, {
            status: 'suspended',
            suspendedAt: LATER,
            updatedAt: LATER,
          }),
        tenantB,
      );

      // Assert
      const truth = await h.truth`
      SELECT status, suspended_at, updated_at FROM tenant_members
      WHERE tenant_id = ${env.tenantId} AND user_id = ${alice.id}`;
      expect({ updated, truth: [...truth] }).toEqual({
        updated: null,
        truth: [{ status: 'active', suspended_at: null, updated_at: NOW }],
      });
    },
  );

  itEnv(
    "tenant B's handle cannot rename tenant A's group (null) and the row is unchanged",
    async (env) => {
      // Arrange
      const tenantB = uuidv7();
      await seedTenant(env);
      await seedTenant(env, tenantB, 'b');
      const group = await seedGroup(env, 'Backend');

      // Act
      const updated = await env.inTenant(
        (tx) => repo.groups.update(tx, group.id, { name: 'Hijacked', updatedAt: LATER }),
        tenantB,
      );

      // Assert
      const truth = await h.truth`
      SELECT name, updated_at FROM groups WHERE id = ${group.id}`;
      expect({ updated, truth: [...truth] }).toEqual({
        updated: null,
        truth: [{ name: 'Backend', updated_at: NOW }],
      });
    },
  );

  itEnv(
    "tenant B's handle cannot delete tenant A's group (false); the group and its members remain",
    async (env) => {
      // Arrange
      const tenantB = uuidv7();
      await seedTenant(env);
      await seedTenant(env, tenantB, 'b');
      const alice = await seedMember(env, 'alice');
      const group = await seedGroup(env, 'Backend');
      await env.inTenant((tx) => repo.groups.addMembers(tx, group.id, [alice.id], null, NOW));

      // Act
      const deleted = await env.inTenant((tx) => repo.groups.delete(tx, group.id), tenantB);

      // Assert
      const [counts] = await h.truth<{ groups: number; groupMembers: number }[]>`
      SELECT
        (SELECT count(*)::int FROM groups        WHERE id = ${group.id})       AS "groups",
        (SELECT count(*)::int FROM group_members WHERE group_id = ${group.id}) AS "groupMembers"`;
      expect({ deleted, counts }).toEqual({
        deleted: false,
        counts: { groups: 1, groupMembers: 1 },
      });
    },
  );

  itEnv("tenant B's handle cannot read tenant A's session by id or by secret hash", async (env) => {
    // Arrange
    const tenantB = uuidv7();
    await seedTenant(env);
    await seedTenant(env, tenantB, 'b');
    const alice = await seedMember(env, 'alice');
    const session = sessionRecord(env.tenantId, alice.id);
    await seedSessions(env, [session]);

    // Act
    const seen = await env.inTenant(
      async (tx) => ({
        byId: await repo.sessions.findById(tx, session.id),
        byHash: await repo.sessions.findForAuth(tx, session.secretHash),
      }),
      tenantB,
    );

    // Assert — satır gerçekten var (null yokluktan değil izolasyondan)
    const [exists] = await h.truth<{ count: number }[]>`
      SELECT count(*)::int AS count FROM sessions WHERE id = ${session.id}`;
    expect({ seen, rowsInDb: exists?.count }).toEqual({
      seen: { byId: null, byHash: null },
      rowsInDb: 1,
    });
  });

  itEnv(
    "tenant B's handle cannot read tenant A's api token by id or by secret hash",
    async (env) => {
      // Arrange
      const tenantB = uuidv7();
      await seedTenant(env);
      await seedTenant(env, tenantB, 'b');
      const alice = await seedMember(env, 'alice');
      const token = apiTokenRecord(env.tenantId, alice.id);
      await seedApiTokens(env, [token]);

      // Act
      const seen = await env.inTenant(
        async (tx) => ({
          byId: await repo.apiTokens.findById(tx, token.id),
          byHash: await repo.apiTokens.findForAuth(tx, token.secretHash),
        }),
        tenantB,
      );

      // Assert
      const [exists] = await h.truth<{ count: number }[]>`
      SELECT count(*)::int AS count FROM api_tokens WHERE id = ${token.id}`;
      expect({ seen, rowsInDb: exists?.count }).toEqual({
        seen: { byId: null, byHash: null },
        rowsInDb: 1,
      });
    },
  );
});
