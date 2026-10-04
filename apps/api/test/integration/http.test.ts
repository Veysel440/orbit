import { createAuthzConsumers, createMemoryCacheStore, type AuthzModule } from '@orbit/authz';
import { silentLogger, systemClock, uuidv7, type EventEnvelope } from '@orbit/core';
import { createDb, type DbConnection } from '@orbit/db';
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

describe('apps/api full stack (real Postgres, dev login, identity routes)', () => {
  const urls = resolveTestDbUrls(API_TEST_DB);
  let db: DbConnection;
  let truth: Sql;
  let app: FastifyInstance;
  let authz: AuthzModule;
  let cache: ReturnType<typeof createMemoryCacheStore>;
  let identityPort: ReturnType<typeof wireIdentity>['identity']['readPort'];
  const slug = `api${uuidv7().slice(-8)}`;
  let tenantId: string;
  let adminId: string;

  beforeAll(async () => {
    db = createDb({ url: urls.app, max: 5, applicationName: 'orbit-api-int' });
    truth = postgres(urls.migrator, { max: 1, onnotice: () => undefined });
    const config = loadConfig({
      NODE_ENV: 'test',
      DATABASE_URL: urls.app,
      REDIS_URL: 'redis://localhost:6379',
      AUTH_SECRET: 'integration-test-secret-integration-test-secret',
      AUTH_DEV_LOGIN: 'true',
    });
    const { identity, cookies, identityHttp } = wireIdentity({
      config,
      log: silentLogger,
      oidc: createFakeOidcPort(),
    });
    identityPort = identity.readPort;
    // authz: gerçek DB, cache in-memory (bu test Redis'e bağımlı değil)
    cache = createMemoryCacheStore(systemClock);
    authz = wireAuthz({ config, log: silentLogger, identity, cache });
    app = await buildApp({ logger: false, deps: { db, identity, authz, cookies, identityHttp } });
    await app.ready();
    const created = await identity.tenants.create(db, {
      slug,
      name: 'API Test',
      admin: { email: `admin-${slug}@example.test`, name: 'Admin' },
    });
    tenantId = created.tenant.id;
    adminId = created.adminUserId;
  });

  afterAll(async () => {
    await app.close();
    await db.close();
    await truth.end({ timeout: 5 });
  });

  const cookieOf = (setCookie: unknown) =>
    String(setCookie).split(';')[0]!.slice('orbit_sid='.length);
  // E1: dev-login yanıtı oturumun CSRF token'ını taşır; çerez → token eşlemesi mutasyonlarda başlık olur
  const csrfTokens = new Map<string, string>();
  const remember = (login: {
    headers: Record<string, unknown>;
    json: () => { csrfToken: string };
  }): string => {
    const cookie = cookieOf(login.headers['set-cookie']);
    csrfTokens.set(cookie, login.json().csrfToken);
    return cookie;
  };
  const csrfOf = (cookie: string) => ({ 'x-csrf-token': csrfTokens.get(cookie)! });

  it('#13 invite → dev login activates → /me → groups via HTTP → CSRF → outbox rows; header + cookie attributes', async () => {
    // davetli admin dev-login ile aktifleşir
    const login = await app.inject({
      method: 'POST',
      url: '/auth/dev/login',
      payload: { tenant: slug, email: `admin-${slug}@example.test` },
    });
    expect(login.statusCode).toBe(200);
    expect(login.json()).toMatchObject({ tenantId, userId: adminId });
    const setCookie = String(login.headers['set-cookie']);
    expect(setCookie).toMatch(/^orbit_sid=/);
    expect(setCookie).toMatch(/HttpOnly/);
    expect(setCookie).toMatch(/SameSite=Lax/);
    const cookie = remember(login);

    const me = await app.inject({ method: 'GET', url: '/me', cookies: { orbit_sid: cookie } });
    expect(me.statusCode).toBe(200);
    expect(me.json()).toMatchObject({
      user: { id: adminId },
      tenant: { slug },
      membership: { status: 'active', isTenantAdmin: true },
      groupIds: [],
    });
    expect(me.headers['cache-control']).toBe('no-store');
    expect(me.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);

    // davet (HTTP) + grup + üyelik
    const invited = await app.inject({
      method: 'POST',
      url: '/members/invite',
      cookies: { orbit_sid: cookie },
      headers: csrfOf(cookie),
      payload: { email: `bob-${slug}@example.test`, name: 'Bob' },
    });
    expect(invited.statusCode).toBe(201);
    const bobId = invited.json().user.id as string;

    const noCsrf = await app.inject({
      method: 'POST',
      url: '/groups',
      cookies: { orbit_sid: cookie },
      payload: { name: 'qa' },
    });
    expect(noCsrf.statusCode).toBe(403);
    expect(noCsrf.json().error.details).toEqual({ reason: 'CSRF_TOKEN_MISSING' });
    expect(login.json().csrfToken).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const group = await app.inject({
      method: 'POST',
      url: '/groups',
      cookies: { orbit_sid: cookie },
      headers: csrfOf(cookie),
      payload: { name: 'qa' },
    });
    expect(group.statusCode).toBe(201);
    const groupId = group.json().id as string;
    const put = await app.inject({
      method: 'PUT',
      url: `/groups/${groupId}/members`,
      cookies: { orbit_sid: cookie },
      headers: csrfOf(cookie),
      payload: { userIds: [adminId, bobId] },
    });
    expect(put.statusCode).toBe(200);
    expect(put.json().added.sort()).toEqual([adminId, bobId].sort());

    const meAfter = await app.inject({ method: 'GET', url: '/me', cookies: { orbit_sid: cookie } });
    expect(meAfter.json().groupIds).toEqual([groupId]);
    const members = await app.inject({
      method: 'GET',
      url: `/groups/${groupId}/members`,
      cookies: { orbit_sid: cookie },
    });
    expect(members.json().items).toHaveLength(2);
    expect(members.json().nextCursor).toBeNull();
    // keyset (ADR-0007): limit=1 → imzalı cursor → ikinci sayfa; kurcalanmış cursor 422 CURSOR_INVALID
    const firstPage = await app.inject({
      method: 'GET',
      url: `/groups/${groupId}/members?limit=1`,
      cookies: { orbit_sid: cookie },
    });
    expect(firstPage.json().items).toHaveLength(1);
    const nextCursor = firstPage.json().nextCursor as string;
    expect(nextCursor).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/);
    const secondPage = await app.inject({
      method: 'GET',
      url: `/groups/${groupId}/members?limit=1&cursor=${encodeURIComponent(nextCursor)}`,
      cookies: { orbit_sid: cookie },
    });
    expect(secondPage.json().items).toHaveLength(1);
    expect(secondPage.json().nextCursor).toBeNull();
    expect([firstPage.json().items[0].user.id, secondPage.json().items[0].user.id].sort()).toEqual(
      [adminId, bobId].sort(),
    );
    const tampered = await app.inject({
      method: 'GET',
      url: `/groups/${groupId}/members?cursor=${encodeURIComponent(`${nextCursor.slice(0, -1)}${nextCursor.endsWith('x') ? 'y' : 'x'}`)}`,
      cookies: { orbit_sid: cookie },
    });
    expect(tampered.statusCode).toBe(422);
    expect(tampered.json().error.details).toMatchObject({
      reason: 'CURSOR_INVALID',
      code: 'BAD_SIGNATURE',
    });

    // bob (davetli) dev-login → aktif; admin değil → invite 403; /members e-postasız
    const bobLogin = await app.inject({
      method: 'POST',
      url: '/auth/dev/login',
      payload: { tenant: slug, email: `bob-${slug}@example.test` },
    });
    expect(bobLogin.statusCode).toBe(200);
    const bobCookie = remember(bobLogin);
    const bobInvite = await app.inject({
      method: 'POST',
      url: '/members/invite',
      cookies: { orbit_sid: bobCookie },
      headers: csrfOf(bobCookie),
      payload: { email: 'x@example.test' },
    });
    expect(bobInvite.statusCode).toBe(403);
    const list = await app.inject({
      method: 'GET',
      url: '/members',
      cookies: { orbit_sid: bobCookie },
    });
    expect(list.statusCode).toBe(200);
    expect(
      list.json().items.every((m: { user: { email?: string } }) => m.user.email === undefined),
    ).toBe(true);

    // API token ile Bearer erişimi; token ile token üretimi yasak
    const minted = await app.inject({
      method: 'POST',
      url: '/me/api-tokens',
      cookies: { orbit_sid: cookie },
      headers: csrfOf(cookie),
      payload: { name: 'ci', scopes: ['read'] },
    });
    expect(minted.statusCode).toBe(201);
    const bearer = minted.json().token as string;
    const viaBearer = await app.inject({
      method: 'GET',
      url: '/me',
      headers: { authorization: `Bearer ${bearer}` },
    });
    expect(viaBearer.statusCode).toBe(200);
    expect(viaBearer.json().auth).toEqual({ kind: 'api_token', scopes: ['read'] });
    const tokenWrite = await app.inject({
      method: 'POST',
      url: '/groups',
      headers: { authorization: `Bearer ${bearer}` },
      payload: { name: 'nope' },
    });
    expect(tokenWrite.statusCode).toBe(403); // read scope tenant admin'i daraltır

    // outbox: tek tx'te yazılan event'ler
    const events = await truth<
      { event_type: string }[]
    >`SELECT event_type FROM outbox_events WHERE tenant_id = ${tenantId} ORDER BY occurred_at, id`;
    const types = events.map((e: { event_type: string }) => e.event_type);
    for (const expected of [
      'tenant.created',
      'tenant_member.invited',
      'tenant_member.updated',
      'auth.session_created',
      'group.created',
      'group_members.changed',
      'api_token.created',
    ]) {
      expect(types, expected).toContain(expected);
    }

    // logout → 401 + çerez temizleme
    const logout = await app.inject({
      method: 'POST',
      url: '/auth/logout',
      cookies: { orbit_sid: cookie },
      headers: csrfOf(cookie),
    });
    expect(logout.statusCode).toBe(204);
    expect(String(logout.headers['set-cookie'])).toMatch(/orbit_sid=;/);
    const gone = await app.inject({ method: 'GET', url: '/me', cookies: { orbit_sid: cookie } });
    expect(gone.statusCode).toBe(401);
  });

  it('unknown tenant slug on dev login → 404; non-member → 403 NOT_A_MEMBER; health stays public', async () => {
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/auth/dev/login',
          payload: { tenant: 'nope', email: 'x@example.test' },
        })
      ).statusCode,
    ).toBe(404);
    const stranger = await app.inject({
      method: 'POST',
      url: '/auth/dev/login',
      payload: { tenant: slug, email: `stranger-${slug}@example.test` },
    });
    expect(stranger.statusCode).toBe(403);
    expect(stranger.json().error.details).toEqual({ reason: 'NOT_A_MEMBER' });
    expect((await app.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);
  });

  /** Worker'ı simüle eder: outbox'taki yeni authz/identity event'lerini invalidator consumer'ından geçirir. */
  const runInvalidator = async (afterEventId: string | null) => {
    // A7b: worker kompozisyonu cleanup consumer'ına identity read port'unu geçirir (main.ts: createIdentityReadPort())
    const [invalidator] = createAuthzConsumers({
      cache,
      clock: systemClock,
      log: silentLogger,
      identity: identityPort,
    });
    const rows = await truth<
      Array<{
        id: string;
        tenant_id: string;
        aggregate_type: string;
        aggregate_id: string;
        event_type: string;
        schema_version: number;
        payload: unknown;
        occurred_at: Date;
      }>
    >`
      SELECT id, tenant_id, aggregate_type, aggregate_id, event_type, schema_version, payload, occurred_at
        FROM outbox_events WHERE tenant_id = ${tenantId} ${afterEventId ? truth`AND id > ${afterEventId}` : truth``} ORDER BY occurred_at, id`;
    for (const row of rows) {
      const envelope: EventEnvelope = {
        eventId: row.id,
        tenantId: row.tenant_id,
        aggregateType: row.aggregate_type,
        aggregateId: row.aggregate_id,
        eventType: row.event_type,
        schemaVersion: row.schema_version,
        payload: row.payload,
        actorId: null,
        requestId: null,
        occurredAt: row.occurred_at.toISOString(),
      };
      await db.tenant(tenantId, (tx) =>
        invalidator!.handle(envelope, { tx, log: silentLogger, clock: systemClock, attempt: 1 }),
      );
    }
    return rows[rows.length - 1]?.id ?? afterEventId;
  };

  it('#12 authz full stack: provisioning via createTenant → scheme → grant → assign → permissions/me; 404/403 bodies carry requestId', async () => {
    const login = await app.inject({
      method: 'POST',
      url: '/auth/dev/login',
      payload: { tenant: slug, email: `admin-${slug}@example.test` },
    });
    const admin = remember(login);
    // tenants.create (beforeAll) aynı tx'te provisioning yaptı: 3 yerleşik rol + Default (46 grant)
    const [counts] = await truth<[{ roles: number; grants: number }]>`
      SELECT (SELECT count(*)::int FROM project_roles WHERE tenant_id = ${tenantId}) AS roles,
             (SELECT count(*)::int FROM permission_grants WHERE tenant_id = ${tenantId}) AS grants`;
    expect(counts).toEqual({ roles: 3, grants: 46 });
    const schemes = await app.inject({
      method: 'GET',
      url: '/permission-schemes',
      cookies: { orbit_sid: admin },
    });
    expect(schemes.statusCode).toBe(200);
    const defaultScheme = schemes.json().find((s: { isDefault: boolean }) => s.isDefault);
    expect(defaultScheme).toMatchObject({ name: 'Default', projectCount: 0 });

    // üye (bob) — davetli; dev login ile aktifleşir
    const invited = await app.inject({
      method: 'POST',
      url: '/members/invite',
      cookies: { orbit_sid: admin },
      headers: csrfOf(admin),
      payload: { email: `dev-${slug}@example.test`, name: 'Dev' },
    });
    const devId = invited.json().user.id as string;
    const devLogin = await app.inject({
      method: 'POST',
      url: '/auth/dev/login',
      payload: { tenant: slug, email: `dev-${slug}@example.test` },
    });
    const dev = remember(devLogin);
    const projectId = uuidv7();

    // dev: proje görünmez (browse yok) → 404 + requestId
    const hidden = await app.inject({
      method: 'GET',
      url: `/projects/${projectId}/roles`,
      cookies: { orbit_sid: dev },
    });
    expect(hidden.statusCode).toBe(404);
    expect(hidden.json().error).toMatchObject({ code: 'NOT_FOUND', requestId: expect.any(String) });

    // admin: yeni scheme (Default kopyası) → 'issue.create' grant'i kaldır → projeye ata → dev'i DEV yap
    const created = await app.inject({
      method: 'POST',
      url: '/permission-schemes',
      cookies: { orbit_sid: admin },
      headers: csrfOf(admin),
      payload: { name: 'Locked', copyFromSchemeId: defaultScheme.id },
    });
    expect(created.statusCode).toBe(201);
    const schemeId = created.json().id as string;
    const detail = await app.inject({
      method: 'GET',
      url: `/permission-schemes/${schemeId}`,
      cookies: { orbit_sid: admin },
    });
    const grants = detail.json().grants as Array<{
      id: string;
      permission: string;
      granteeType: string;
    }>;
    expect(grants).toHaveLength(46);
    for (const grant of grants.filter((g) => g.permission === 'issue.create')) {
      const removed = await app.inject({
        method: 'DELETE',
        url: `/permission-schemes/${schemeId}/grants/${grant.id}`,
        cookies: { orbit_sid: admin },
        headers: csrfOf(admin),
      });
      expect(removed.statusCode).toBe(204);
    }
    const assigned = await app.inject({
      method: 'PUT',
      url: `/projects/${projectId}/permission-scheme`,
      cookies: { orbit_sid: admin },
      headers: csrfOf(admin),
      payload: { schemeId },
    });
    expect(assigned.json()).toEqual({ schemeId, inherited: false });
    const roles = await app.inject({
      method: 'GET',
      url: '/project-roles',
      cookies: { orbit_sid: admin },
    });
    const devRole = roles.json().find((r: { builtinKey: string }) => r.builtinKey === 'developer');
    const actors = await app.inject({
      method: 'PUT',
      url: `/projects/${projectId}/roles/${devRole.id}/actors`,
      cookies: { orbit_sid: admin },
      headers: csrfOf(admin),
      payload: { actors: [{ type: 'user', id: devId }] },
    });
    expect(actors.json()).toEqual({ added: [{ type: 'user', id: devId }], removed: [] });

    // worker yolu: consumer gen token'larını yeniler; L1 (500 ms, gerçek saat) dolunca yeni kurallar görünür
    await runInvalidator(null);
    await new Promise((resolve) => setTimeout(resolve, 550));

    // dev: browse var, issue.create yok (Locked'tan kaldırıldı), project.admin yok → 403 + details
    const mine = await app.inject({
      method: 'GET',
      url: `/projects/${projectId}/permissions/me`,
      cookies: { orbit_sid: dev },
    });
    expect(mine.statusCode).toBe(200);
    const perms = mine.json().permissions.map((p: { permission: string }) => p.permission);
    expect(perms).toContain('project.browse');
    expect(perms).toContain('issue.edit');
    expect(perms).not.toContain('issue.create');
    expect(perms).not.toContain('project.admin');
    const denied = await app.inject({
      method: 'PUT',
      url: `/projects/${projectId}/roles/${devRole.id}/actors`,
      cookies: { orbit_sid: dev },
      headers: csrfOf(dev),
      payload: { actors: [] },
    });
    expect(denied.statusCode).toBe(403);
    expect(denied.json().error).toMatchObject({
      code: 'FORBIDDEN',
      details: { permission: 'project.admin', projectId },
      requestId: expect.any(String),
    });
    // scheme kullanımda → silinemez (409); atama kaldırılınca silinir
    expect(
      (
        await app.inject({
          method: 'DELETE',
          url: `/permission-schemes/${schemeId}`,
          cookies: { orbit_sid: admin },
          headers: csrfOf(admin),
        })
      ).statusCode,
    ).toBe(409);
    await app.inject({
      method: 'PUT',
      url: `/projects/${projectId}/permission-scheme`,
      cookies: { orbit_sid: admin },
      headers: csrfOf(admin),
      payload: { schemeId: null },
    });
    expect(
      (
        await app.inject({
          method: 'DELETE',
          url: `/permission-schemes/${schemeId}`,
          cookies: { orbit_sid: admin },
          headers: csrfOf(admin),
        })
      ).statusCode,
    ).toBe(204);

    // outbox: authz.changed satırları (scheme.created, grant.removed ×2, project_scheme.assigned ×2, role_actors.replaced, scheme.deleted)
    const [{ n }] = await truth<[{ n: number }]>`
      SELECT count(*)::int AS n FROM outbox_events WHERE tenant_id = ${tenantId} AND event_type = 'authz.changed'`;
    expect(n).toBeGreaterThanOrEqual(8); // + tenant.provisioned
  });
});
