import { silentLogger, uuidv7 } from '@orbit/core';
import { createDb, type DbConnection } from '@orbit/db';
import { resolveTestDbUrls } from '@orbit/db/testing';
import { createFakeOidcPort } from '@orbit/identity/testing';
import type { FastifyInstance } from 'fastify';
import postgres, { type Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildApp } from '../../src/app.js';
import { loadConfig } from '../../src/config.js';
import { wireIdentity } from '../../src/identity.js';
import { API_TEST_DB } from './global-setup.js';

const CSRF = { 'x-requested-with': 'orbit' };

describe('apps/api full stack (real Postgres, dev login, identity routes)', () => {
  const urls = resolveTestDbUrls(API_TEST_DB);
  let db: DbConnection;
  let truth: Sql;
  let app: FastifyInstance;
  const slug = `api${uuidv7().slice(-8)}`;
  let tenantId: string;
  let adminId: string;

  beforeAll(async () => {
    db = createDb({ url: urls.app, max: 5, applicationName: 'orbit-api-int' });
    truth = postgres(urls.migrator, { max: 1, onnotice: () => undefined });
    const config = loadConfig({
      NODE_ENV: 'test',
      DATABASE_URL: urls.app,
      AUTH_SECRET: 'integration-test-secret-integration-test-secret',
      AUTH_DEV_LOGIN: 'true',
    });
    const { identity, cookies } = wireIdentity({
      config,
      log: silentLogger,
      oidc: createFakeOidcPort(),
    });
    app = await buildApp({ logger: false, deps: { db, identity, cookies } });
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
    const cookie = cookieOf(login.headers['set-cookie']);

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
      headers: CSRF,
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
    expect(noCsrf.json().error.details).toEqual({ reason: 'CSRF_HEADER_REQUIRED' });

    const group = await app.inject({
      method: 'POST',
      url: '/groups',
      cookies: { orbit_sid: cookie },
      headers: CSRF,
      payload: { name: 'qa' },
    });
    expect(group.statusCode).toBe(201);
    const groupId = group.json().id as string;
    const put = await app.inject({
      method: 'PUT',
      url: `/groups/${groupId}/members`,
      cookies: { orbit_sid: cookie },
      headers: CSRF,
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
    expect(members.json()).toHaveLength(2);

    // bob (davetli) dev-login → aktif; admin değil → invite 403; /members e-postasız
    const bobLogin = await app.inject({
      method: 'POST',
      url: '/auth/dev/login',
      payload: { tenant: slug, email: `bob-${slug}@example.test` },
    });
    expect(bobLogin.statusCode).toBe(200);
    const bobCookie = cookieOf(bobLogin.headers['set-cookie']);
    const bobInvite = await app.inject({
      method: 'POST',
      url: '/members/invite',
      cookies: { orbit_sid: bobCookie },
      headers: CSRF,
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
      headers: CSRF,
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
      headers: CSRF,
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
});
