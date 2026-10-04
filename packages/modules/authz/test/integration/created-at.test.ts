import { FixedClock, asDbInstant, uuidv7 } from '@orbit/core';
import type { RoleActor } from '@orbit/contracts';
import { drizzleTx, type TenantTx } from '@orbit/db';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import type { Grant } from '../../src/index.js';
import { createHarness, deferred, type Harness } from './harness.js';

/**
 * A7b · S2 ek şartı (saat kaynağı) + BG-68 sınırı — gerçek Postgres.
 *
 * Uzlaştırma (member_removed / member_invited) "üyelik `since`'inden ÖNCE yazılmış" aktör/grant satırlarını siler
 * (`deleteByActor` / `deleteByGrantee` `{ createdBefore: since }`, katı `<`). Bunun doğru olması için üç tablonun
 * `created_at`'ı AYNI saatten gelir: DB `clock_timestamp()` (insert ifadesinin anı). A7b öncesi `permission_grants`
 * uygulama saati (FixedClock), `project_role_actors` DB `now()` (tx başlangıcı) idi → davetten önce başlamış ama davet
 * commit'inden sonra yazan tx'in satırı "eski" görünüp siliniyordu; uygulama saati kayınca sınır tamamen kayıyordu.
 *
 * `created_at`'ı µs hassasiyetle kurmak için satır repository ile (orbit_app) yazılır, yalnızca `created_at` truth
 * (migrator) bağlantısıyla güncellenir (a7b-spec "truth bağlantısıyla created_at'ı doğrudan yaz").
 */
let h: Harness;
const tenants: string[] = [];

beforeAll(async () => {
  h = await createHarness();
});

afterEach(async () => {
  for (const tenantId of tenants.splice(0)) await h.deleteTenant(tenantId);
});

afterAll(async () => {
  await h.close();
});

// Milisaniyenin İÇİNDE bir an (S2 (a)): −1 µs / tam / +1 µs aynı milisaniyede — JS `Date` bunları ayıramaz, SQL ayırır
const SINCE = '2026-10-01 00:00:00.000500+00';

/** Bugün olmayan `opts` parametresiyle repo çağrısı (yoksa açık TypeError). */
function callRepo<T>(target: object, name: string, ...args: unknown[]): Promise<T> {
  const fn = (target as Record<string, unknown>)[name];
  if (typeof fn !== 'function') throw new TypeError(`${name} is not implemented`);
  return (fn as (...a: unknown[]) => Promise<T>).apply(target, args);
}

interface Arena {
  tenantId: string;
  roleId: string;
  schemeId: string;
}

async function arena(): Promise<Arena> {
  const tenantId = await h.createTenantRow();
  tenants.push(tenantId);
  const roleId = uuidv7();
  const schemeId = uuidv7();
  const now = h.clock.now();
  await h.db.tenant(tenantId, async (tx) => {
    const ctx = { tx, tenantId };
    await h.repo.roles.insert(ctx, {
      id: roleId,
      name: 'Clocked',
      description: null,
      builtinKey: null,
      createdAt: now,
      updatedAt: now,
    });
    await h.repo.schemes.insert(ctx, {
      id: schemeId,
      name: 'Clocked',
      description: null,
      isDefault: false,
      createdAt: now,
      updatedAt: now,
    });
  });
  return { tenantId, roleId, schemeId };
}

const userGrant = (
  a: Arena,
  userId: string,
  permission: Grant['permission'],
  createdAt: Date,
): Grant => ({
  id: uuidv7(),
  schemeId: a.schemeId,
  permission,
  granteeType: 'user',
  granteeId: userId,
  condition: [],
  createdAt,
  createdBy: null,
});

const userActor = (id: string): RoleActor => ({ type: 'user', id });

/** DB saati (µs, metin) — pencere uçları. */
async function dbClock(): Promise<string> {
  const [row] = await h.truth<Array<{ t: string }>>`SELECT clock_timestamp()::text AS t`;
  return row!.t;
}

async function grantsWithin(ids: readonly string[], from: string, to: string) {
  const rows = await h.truth<Array<{ id: string; within: boolean }>>`
    SELECT id, (created_at >= ${from}::text::timestamptz AND created_at <= ${to}::text::timestamptz) AS within
      FROM permission_grants WHERE id IN ${h.truth(ids as string[])} ORDER BY id`;
  return Object.fromEntries(rows.map((r) => [r.id, r.within]));
}

describe('createdBefore is a strict µs boundary (BG-68 reconciliation)', () => {
  it('roleActors.deleteByActor({ createdBefore: since }) removes the row created 1 µs before since and keeps the rows created at since and 1 µs after', async () => {
    // Arrange
    const a = await arena();
    const user = uuidv7();
    const [before, at, after] = [uuidv7(), uuidv7(), uuidv7()];
    await h.db.tenant(a.tenantId, async (tx) => {
      for (const projectId of [before, at, after])
        await h.repo.roleActors.insertMany(
          { tx, tenantId: a.tenantId },
          projectId,
          a.roleId,
          [userActor(user)],
          null,
        );
    });
    await h.truth`
      UPDATE project_role_actors SET created_at = CASE project_id
          WHEN ${before}::uuid THEN ${SINCE}::text::timestamptz - interval '1 microsecond'
          WHEN ${at}::uuid     THEN ${SINCE}::text::timestamptz
          ELSE                      ${SINCE}::text::timestamptz + interval '1 microsecond' END
       WHERE tenant_id = ${a.tenantId} AND actor_id = ${user}`;

    // Act
    const removed = await h.db.tenant(a.tenantId, (tx) =>
      callRepo<number>(
        h.repo.roleActors,
        'deleteByActor',
        { tx, tenantId: a.tenantId },
        userActor(user),
        { createdBefore: SINCE },
      ),
    );

    // Assert
    const left = await h.truth<Array<{ project_id: string }>>`
      SELECT project_id FROM project_role_actors WHERE tenant_id = ${a.tenantId} AND actor_id = ${user} ORDER BY project_id`;
    expect({ removed, left: left.map((r) => r.project_id) }).toEqual({
      removed: 1,
      left: [at, after].sort(),
    });
  });

  it('grants.deleteByGrantee(user, { createdBefore: since }) removes only the grant created 1 µs before since', async () => {
    // Arrange
    const a = await arena();
    const user = uuidv7();
    const appTime = h.clock.now();
    const [g1, g2, g3] = [
      userGrant(a, user, 'issue.edit', appTime),
      userGrant(a, user, 'project.browse', appTime),
      userGrant(a, user, 'comment.add', appTime),
    ];
    await h.db.tenant(a.tenantId, (tx) =>
      h.repo.grants.insertMany({ tx, tenantId: a.tenantId }, [g1, g2, g3]),
    );
    await h.truth`
      UPDATE permission_grants SET created_at = CASE id
          WHEN ${g1.id}::uuid THEN ${SINCE}::text::timestamptz - interval '1 microsecond'
          WHEN ${g2.id}::uuid THEN ${SINCE}::text::timestamptz
          ELSE                     ${SINCE}::text::timestamptz + interval '1 microsecond' END
       WHERE tenant_id = ${a.tenantId} AND grantee_id = ${user}`;

    // Act
    const removed = await h.db.tenant(a.tenantId, (tx) =>
      callRepo<Grant[]>(
        h.repo.grants,
        'deleteByGrantee',
        { tx, tenantId: a.tenantId },
        'user',
        user,
        {
          createdBefore: SINCE,
        },
      ),
    );

    // Assert
    const left = await h.truth<Array<{ id: string }>>`
      SELECT id FROM permission_grants WHERE tenant_id = ${a.tenantId} AND grantee_id = ${user} ORDER BY id`;
    expect({ removed: removed.map((g) => g.id), left: left.map((r) => r.id) }).toEqual({
      removed: [g1.id],
      left: [g2.id, g3.id].sort(),
    });
  });
});

describe('BL-200: residueGranteeIds compares created_at with the membership bound in SQL, to the microsecond', () => {
  it('a user grant 1 µs before since (same millisecond) is a residue; at since and 1 µs after are not; other users and schemes are ignored', async () => {
    // Arrange — üç kullanıcı, her biri tek user grant'i; sınır milisaniyenin içinde (JS `Date` ayıramaz)
    const a = await arena();
    const [before, exact, after, unbounded] = [uuidv7(), uuidv7(), uuidv7(), uuidv7()];
    const appTime = h.clock.now();
    const grants = [
      userGrant(a, before, 'issue.edit', appTime),
      userGrant(a, exact, 'issue.edit', appTime),
      userGrant(a, after, 'issue.edit', appTime),
      userGrant(a, unbounded, 'issue.edit', appTime),
    ];
    await h.db.tenant(a.tenantId, (tx) =>
      h.repo.grants.insertMany({ tx, tenantId: a.tenantId }, grants),
    );
    await h.truth`
      UPDATE permission_grants SET created_at = CASE grantee_id
          WHEN ${before}::uuid THEN ${SINCE}::text::timestamptz - interval '1 microsecond'
          WHEN ${exact}::uuid  THEN ${SINCE}::text::timestamptz
          ELSE                      ${SINCE}::text::timestamptz + interval '1 microsecond' END
       WHERE tenant_id = ${a.tenantId}`;

    // Act — `unbounded` için sınır verilmez (üye değil / sorulmadı)
    const residue = await h.db.tenant(a.tenantId, (tx) =>
      h.repo.grants.residueGranteeIds({ tx, tenantId: a.tenantId }, a.schemeId, [
        { userId: before, before: asDbInstant(SINCE) },
        { userId: exact, before: asDbInstant(SINCE) },
        { userId: after, before: asDbInstant(SINCE) },
      ]),
    );
    const otherScheme = await h.db.tenant(a.tenantId, (tx) =>
      h.repo.grants.residueGranteeIds({ tx, tenantId: a.tenantId }, uuidv7(), [
        { userId: before, before: asDbInstant(SINCE) },
      ]),
    );

    // Assert
    expect({ residue, otherScheme }).toEqual({ residue: [before], otherScheme: [] });
  });
});

describe('created_at comes from the DB clock (clock_timestamp), independent of the application clock', () => {
  it.each([
    ['2000 (app clock far behind)', '2000-01-01T00:00:00.000Z'],
    ['2100 (app clock far ahead)', '2100-01-01T00:00:00.000Z'],
  ])(
    'grants.insert / insertMany / insertIfAbsent with domain createdAt %s store created_at inside the DB-clock window of the call',
    async (_, appIso) => {
      // Arrange
      const a = await arena();
      const appTime = new Date(appIso);
      const user = uuidv7();
      const [single, many, ifAbsent] = [
        userGrant(a, user, 'issue.edit', appTime),
        userGrant(a, user, 'project.browse', appTime),
        userGrant(a, user, 'comment.add', appTime),
      ];
      const from = await dbClock();

      // Act
      await h.db.tenant(a.tenantId, async (tx) => {
        const ctx = { tx, tenantId: a.tenantId };
        await h.repo.grants.insert(ctx, single);
        await h.repo.grants.insertMany(ctx, [many]);
        await h.repo.grants.insertIfAbsent(ctx, [ifAbsent]);
      });
      const to = await dbClock();

      // Assert
      expect(await grantsWithin([single.id, many.id, ifAbsent.id], from, to)).toEqual({
        [single.id]: true,
        [many.id]: true,
        [ifAbsent.id]: true,
      });
    },
  );

  it('grants.insert returns the stored created_at (RETURNING), not the domain createdAt', async () => {
    // Arrange
    const a = await arena();
    const grant = userGrant(a, uuidv7(), 'issue.edit', new Date('2000-01-01T00:00:00.000Z'));

    // Act
    const returned = await h.db.tenant(a.tenantId, (tx) =>
      h.repo.grants.insert({ tx, tenantId: a.tenantId }, grant),
    );

    // Assert
    const [row] = await h.truth<Array<{ created_at: Date }>>`
      SELECT created_at FROM permission_grants WHERE id = ${grant.id}`;
    expect((returned as Grant | undefined)?.createdAt?.toISOString()).toBe(
      row?.created_at.toISOString(),
    );
  });

  it('roleActors.insertMany stamps the statement time (clock_timestamp), later than its transaction start now()', async () => {
    // Arrange
    const a = await arena();
    const user = uuidv7();
    const projectId = uuidv7();

    // Act
    const txStart = await h.db.tenant(a.tenantId, async (tx) => {
      const rows = (await drizzleTx(tx).execute(sql`SELECT now()::text AS t`)) as unknown as Array<{
        t: string;
      }>;
      await h.repo.roleActors.insertMany(
        { tx, tenantId: a.tenantId },
        projectId,
        a.roleId,
        [userActor(user)],
        null,
      );
      return rows[0]!.t;
    });

    // Assert
    const [row] = await h.truth<Array<{ later: boolean }>>`
      SELECT created_at > ${txStart}::text::timestamptz AS later FROM project_role_actors
       WHERE tenant_id = ${a.tenantId} AND project_id = ${projectId} AND actor_id = ${user}`;
    expect(row?.later).toBe(true);
  });

  it.each([
    ['2000', '2000-01-01T00:00:00.000Z'],
    ['2100', '2100-01-01T00:00:00.000Z'],
  ])(
    'grants.add on an application clock at %s returns a DTO whose createdAt is the stored DB created_at',
    async (_, appIso) => {
      // Arrange
      const a = await arena();
      const admin = uuidv7();
      h.identity.members.set(`${a.tenantId}:${admin}`, { status: 'active', isTenantAdmin: true });
      const skewed = h.withRepo(h.repo, { clock: new FixedClock(appIso) });
      const from = await dbClock();

      // Act
      const dto = await h.db.tenant(a.tenantId, (tx) =>
        skewed.grants.add(
          { tx, tenantId: a.tenantId, actor: { userId: admin, kind: 'user' } },
          a.schemeId,
          { permission: 'comment.add', granteeType: 'anyone_logged_in' },
        ),
      );
      const to = await dbClock();

      // Assert
      const [row] = await h.truth<Array<{ created_at: Date; within: boolean }>>`
        SELECT created_at, (created_at BETWEEN ${from}::text::timestamptz AND ${to}::text::timestamptz) AS within
          FROM permission_grants WHERE id = ${dto.id}`;
      expect({ dto: dto.createdAt, within: row?.within }).toEqual({
        dto: row?.created_at.toISOString(),
        within: true,
      });
    },
  );
});

describe('a transaction that began before the invite but writes after the invite commit keeps its rows (BG-68)', () => {
  it('rows written after `since` by a tx started before it have created_at > since and survive deleteByActor/deleteByGrantee({ createdBefore: since })', async () => {
    // Arrange — davet = ayrı oturumda `clock_timestamp()` (identity'de tenant_members.created_at'ın kaynağı); A ondan önce
    // başlar (now() sabitlenir), ondan sonra yazar
    const a = await arena();
    const user = uuidv7();
    const projectId = uuidv7();
    const grant = userGrant(a, user, 'worklog.add', h.clock.now());
    const started = deferred();
    const proceed = deferred();
    const writer = h.db.tenant(a.tenantId, async (tx: TenantTx) => {
      await drizzleTx(tx).execute(sql`SELECT 1`);
      started.resolve();
      await proceed.promise;
      const ctx = { tx, tenantId: a.tenantId };
      await h.repo.roleActors.insertMany(ctx, projectId, a.roleId, [userActor(user)], null);
      await h.repo.grants.insert(ctx, grant);
    });
    await started.promise;
    const [invite] = await h.truth<Array<{ at: Date; text: string }>>`
      SELECT t AS at, t::text AS text FROM (SELECT clock_timestamp() AS t) s`;
    proceed.resolve();
    await writer;

    // Act — uzlaştırma, `since` = davet anının µs DB metni (S2 (a): port `sinceExact`; ms'e kırpılmaz)
    const removed = await h.db.tenant(a.tenantId, async (tx) => {
      const ctx = { tx, tenantId: a.tenantId };
      return {
        actors: await callRepo<number>(h.repo.roleActors, 'deleteByActor', ctx, userActor(user), {
          createdBefore: invite!.text,
        }),
        grants: (
          await callRepo<Grant[]>(h.repo.grants, 'deleteByGrantee', ctx, 'user', user, {
            createdBefore: invite!.text,
          })
        ).length,
      };
    });

    // Assert
    const [newer] = await h.truth<Array<{ actor: boolean | null; grant: boolean | null }>>`
      SELECT (SELECT created_at > ${invite!.text}::text::timestamptz FROM project_role_actors
                WHERE tenant_id = ${a.tenantId} AND actor_id = ${user}) AS actor,
             (SELECT created_at > ${invite!.text}::text::timestamptz FROM permission_grants
                WHERE id = ${grant.id}) AS grant`;
    expect({ removed, newer }).toEqual({
      removed: { actors: 0, grants: 0 },
      newer: { actor: true, grant: true },
    });
  });
});
