import { createMemoryCacheStore } from '@orbit/authz';
import { silentLogger, systemClock, uuidv7 } from '@orbit/core';
import { createDb, drizzleTx, type DbConnection } from '@orbit/db';
import { resolveTestDbUrls } from '@orbit/db/testing';
import { createFakeOidcPort } from '@orbit/identity/testing';
import type { FastifyInstance } from 'fastify';
import postgres, { type Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildApp } from '../../src/app.js';
import { wireAuthz } from '../../src/authz.js';
import { loadConfig } from '../../src/config.js';
import { wireIdentity } from '../../src/identity.js';
import { API_TEST_DB } from './global-setup.js';

/**
 * A7b — elle doğrulama senaryolarının HTTP karşılıkları (yarışsız, sıralı; http.test.ts kalıbı: tam `buildApp`,
 * dev-login + CSRF, gerçek Postgres, cache in-memory). Her test kendi tenant'ında.
 *  - silinmiş gruba üye ekleme → 404 (yarışlı hâli — bugün 204 + sahte `group_members.changed` — identity paketinde)
 *  - grup kapasitesi (`GROUP_LIMITS.membersPerGroup` = 10 000): 9 999 üyeli gruba bir ekleme 204, sonraki 422
 *  - rol silinince o role verilmiş grant kalmaz (`DELETE /project-roles/:id` → şema detayında grantee R yok)
 * Toplu tohum (10 001 kullanıcı + üyelik + 9 999 grup üyeliği) `db.tenant()` içinde UYGULAMA rolüyle (orbit_app, RLS
 * WITH CHECK) tek ifadeyle; migrator (`truth`) yalnızca söküm.
 */

const GROUP_CAPACITY = 10_000;

type Session = { cookie: string; csrf: { 'x-csrf-token': string } };

describe('A7b manual-check scenarios over HTTP (real Postgres, sequential)', () => {
  const urls = resolveTestDbUrls(API_TEST_DB);
  let db: DbConnection;
  let truth: Sql;
  let app: FastifyInstance;
  let identity: ReturnType<typeof wireIdentity>['identity'];
  const tenants: Array<{ tenantId: string; slug: string }> = [];
  const seededUserPrefixes: string[] = [];

  beforeAll(async () => {
    db = createDb({ url: urls.app, max: 5, applicationName: 'orbit-api-int-membership-http' });
    truth = postgres(urls.migrator, { max: 1, onnotice: () => undefined });
    const config = loadConfig({
      NODE_ENV: 'test',
      DATABASE_URL: urls.app,
      REDIS_URL: 'redis://localhost:6379',
      AUTH_SECRET: 'integration-test-secret-integration-test-secret',
      AUTH_DEV_LOGIN: 'true',
    });
    const wired = wireIdentity({ config, log: silentLogger, oidc: createFakeOidcPort() });
    identity = wired.identity;
    const authz = wireAuthz({
      config,
      log: silentLogger,
      identity,
      cache: createMemoryCacheStore(systemClock),
    });
    app = await buildApp({
      logger: false,
      deps: { db, identity, authz, cookies: wired.cookies, identityHttp: wired.identityHttp },
    });
    await app.ready();
  });

  afterAll(async () => {
    for (const { tenantId, slug } of tenants) {
      await truth.begin(async (sql) => {
        await sql`DELETE FROM outbox_events WHERE tenant_id = ${tenantId}`;
        await sql`DELETE FROM project_permission_schemes WHERE tenant_id = ${tenantId}`;
        await sql`DELETE FROM permission_grants WHERE tenant_id = ${tenantId}`;
        await sql`DELETE FROM project_role_actors WHERE tenant_id = ${tenantId}`;
        await sql`DELETE FROM permission_schemes WHERE tenant_id = ${tenantId}`;
        await sql`DELETE FROM project_roles WHERE tenant_id = ${tenantId}`;
        await sql`DELETE FROM groups WHERE tenant_id = ${tenantId}`;
        await sql`DELETE FROM sessions WHERE tenant_id = ${tenantId}`;
        await sql`DELETE FROM tenant_members WHERE tenant_id = ${tenantId}`;
        await sql`DELETE FROM users WHERE email LIKE ${`%-${slug}@example.test`}`;
        await sql`DELETE FROM tenants WHERE id = ${tenantId}`;
      });
    }
    for (const prefix of seededUserPrefixes) {
      await truth`DELETE FROM users WHERE id::text LIKE ${`${prefix}%`}`;
    }
    await app.close();
    await db.close();
    await truth.end({ timeout: 5 });
  });

  /** Kendi tenant'ı + aktif admin oturumu (dev-login davetliyi aktifleştirir). */
  async function adminTenant(): Promise<{ tenantId: string; admin: Session }> {
    const slug = `mh${uuidv7().replace(/-/g, '').slice(-10)}`;
    const created = await identity.tenants.create(db, {
      slug,
      name: 'Membership HTTP',
      admin: { email: `admin-${slug}@example.test`, name: 'Admin' },
    });
    tenants.push({ tenantId: created.tenant.id, slug });
    const login = await app.inject({
      method: 'POST',
      url: '/auth/dev/login',
      payload: { tenant: slug, email: `admin-${slug}@example.test` },
    });
    expect(login.statusCode).toBe(200);
    return {
      tenantId: created.tenant.id,
      admin: {
        cookie: String(login.headers['set-cookie']).split(';')[0]!.slice('orbit_sid='.length),
        csrf: { 'x-csrf-token': login.json().csrfToken as string },
      },
    };
  }

  const send = (
    session: Session,
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    url: string,
    body?: object,
  ) =>
    app.inject({
      method,
      url,
      cookies: { orbit_sid: session.cookie },
      headers: method === 'GET' ? {} : session.csrf,
      ...(body ? { payload: body } : {}),
    });

  it('adding a member to a deleted group answers 404 NOT_FOUND with requestId and writes no group_members.changed event', async () => {
    // Arrange
    const { tenantId, admin } = await adminTenant();
    const invited = await send(admin, 'POST', '/members/invite', {
      email: `u-${uuidv7().slice(-8)}-${tenants.at(-1)!.slug}@example.test`,
      name: 'U',
    });
    const userId = invited.json().user.id as string;
    const group = await send(admin, 'POST', '/groups', { name: 'doomed' });
    const groupId = group.json().id as string;
    expect((await send(admin, 'DELETE', `/groups/${groupId}`)).statusCode).toBe(204);

    // Act
    const res = await send(admin, 'POST', `/groups/${groupId}/members`, { userId });

    // Assert
    expect({ status: res.statusCode, error: res.json().error }).toEqual({
      status: 404,
      error: {
        code: 'NOT_FOUND',
        message: expect.any(String),
        requestId: res.headers['x-request-id'],
      },
    });
    const [row] = await truth<[{ n: number }]>`
      SELECT count(*)::int AS n FROM outbox_events
       WHERE tenant_id = ${tenantId} AND event_type = 'group_members.changed' AND aggregate_id = ${groupId}`;
    expect(row.n).toBe(0);
  });

  it(`group capacity (${GROUP_CAPACITY}): with ${GROUP_CAPACITY - 1} members one more POST /groups/:id/members → 204, the next → 422 VALIDATION on userIds; member count stays ${GROUP_CAPACITY}`, async () => {
    // Arrange — 10 001 aktif üye; 9 999'u grupta (uygulama rolüyle tek ifade)
    const { tenantId, admin } = await adminTenant();
    const group = await send(admin, 'POST', '/groups', { name: 'full' });
    const groupId = group.json().id as string;
    const prefix = uuidv7().slice(0, 19); // 'xxxxxxxx-xxxx-7xxx-' → koşuya özgü, geçerli v7 biçimi
    seededUserPrefixes.push(prefix);
    const idOf = (g: number) => `${prefix}8000-${g.toString(16).padStart(12, '0')}`;
    await db.tenant(tenantId, (tx) =>
      drizzleTx(tx).execute(`
        WITH u AS (
          INSERT INTO users (id, kind, email, name)
          SELECT ('${prefix}8000-' || lpad(to_hex(g), 12, '0'))::uuid, 'user',
                 'cap' || g || '-${prefix}@example.test', 'cap ' || g
            FROM generate_series(1, ${GROUP_CAPACITY + 1}) AS g
          RETURNING id
        ), m AS (
          INSERT INTO tenant_members (tenant_id, user_id, status)
          SELECT current_setting('app.tenant_id')::uuid, id, 'active' FROM u
          RETURNING user_id
        )
        INSERT INTO group_members (tenant_id, group_id, user_id)
        SELECT current_setting('app.tenant_id')::uuid, '${groupId}'::uuid, user_id
          FROM m
         WHERE user_id <= '${idOf(GROUP_CAPACITY - 1)}'::uuid`),
    );
    const memberCount = async () => {
      const [row] = await truth<[{ n: number }]>`
        SELECT count(*)::int AS n FROM group_members WHERE tenant_id = ${tenantId} AND group_id = ${groupId}`;
      return row.n;
    };
    expect(await memberCount()).toBe(GROUP_CAPACITY - 1);

    // Act
    const last = await send(admin, 'POST', `/groups/${groupId}/members`, {
      userId: idOf(GROUP_CAPACITY),
    });
    const over = await send(admin, 'POST', `/groups/${groupId}/members`, {
      userId: idOf(GROUP_CAPACITY + 1),
    });

    // Assert
    expect({
      last: last.statusCode,
      over: over.statusCode,
      code: over.json().error.code,
      paths: (over.json().error.details.issues as Array<{ path: string }>).map((i) => i.path),
      count: await memberCount(),
    }).toEqual({
      last: 204,
      over: 422,
      code: 'VALIDATION',
      paths: ['userIds'],
      count: GROUP_CAPACITY,
    });
  });

  it('deleting a project role leaves no grant whose grantee is that role (DELETE /project-roles/:id → scheme detail has no project_role R grant)', async () => {
    // Arrange
    const { admin } = await adminTenant();
    const role = await send(admin, 'POST', '/project-roles', { name: 'QA' });
    const roleId = role.json().id as string;
    const schemes = await send(admin, 'GET', '/permission-schemes');
    const defaultSchemeId = schemes.json().find((s: { isDefault: boolean }) => s.isDefault)
      .id as string;
    const granted = await send(admin, 'POST', `/permission-schemes/${defaultSchemeId}/grants`, {
      permission: 'issue.create',
      granteeType: 'project_role',
      granteeId: roleId,
    });
    expect(granted.statusCode).toBe(201);

    // Act
    const deleted = await send(admin, 'DELETE', `/project-roles/${roleId}`);

    // Assert
    const detail = await send(admin, 'GET', `/permission-schemes/${defaultSchemeId}`);
    const leftovers = (
      detail.json().grants as Array<{ granteeType: string; granteeId?: string }>
    ).filter((g) => g.granteeType === 'project_role' && g.granteeId === roleId);
    expect({ deleted: deleted.statusCode, leftovers }).toEqual({ deleted: 204, leftovers: [] });
  });
});
