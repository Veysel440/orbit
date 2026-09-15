import { FixedClock, silentLogger, uuidv7 } from '@orbit/core';
import { DEFAULT_SESSION_POLICY, createIdentity, type IdentityModule } from '@orbit/identity';
import {
  createFakeOidcPort,
  createInMemoryDb,
  createInMemoryIdentityRepository,
  createInMemoryOutbox,
  createInMemoryStore,
  createPlainFlowCookieCodec,
  issueTestSession,
  type InMemoryIdentityStore,
} from '@orbit/identity/testing';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildApp } from '../../src/app.js';

interface Fixture {
  app: FastifyInstance;
  identity: IdentityModule;
  store: InMemoryIdentityStore;
  db: ReturnType<typeof createInMemoryDb>;
  tenantId: string;
  addUser(input: {
    email: string;
    status?: 'invited' | 'active' | 'suspended';
    isTenantAdmin?: boolean;
  }): string;
  cookieFor(userId: string): Promise<string>;
}

async function createFixture(
  options: { devLogin?: boolean; secure?: boolean } = {},
): Promise<Fixture> {
  const store = createInMemoryStore();
  const clock = new FixedClock('2026-09-15T09:00:00.000Z');
  const db = createInMemoryDb();
  const identity = createIdentity({
    clock,
    log: silentLogger,
    oidc: createFakeOidcPort(),
    flowCookie: createPlainFlowCookieCodec(() => clock.now()),
    oidcSettings: {
      redirectUri: 'http://localhost:4000/auth/oidc/callback',
      scopes: 'openid email profile',
      trustEmail: false,
    },
    webUrl: 'http://localhost:3000',
    devLoginEnabled: options.devLogin ?? false,
    repo: createInMemoryIdentityRepository(store),
    outbox: createInMemoryOutbox().port,
    sessionPolicy: DEFAULT_SESSION_POLICY,
  });
  const tenantId = uuidv7();
  const now = clock.now();
  store.tenants.set(tenantId, {
    id: tenantId,
    slug: 'acme',
    name: 'Acme',
    plan: 'free',
    settings: {},
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
  });
  const app = await buildApp({
    logger: false,
    clock,
    deps: { db, identity, cookies: { secure: options.secure ?? false } },
  });
  await app.ready();
  return {
    app,
    identity,
    store,
    db,
    tenantId,
    addUser({ email, status = 'active', isTenantAdmin = false }) {
      const id = uuidv7();
      store.users.set(id, {
        id,
        kind: 'user',
        email,
        name: email.split('@')[0]!,
        avatarUrl: null,
        locale: null,
        timezone: null,
        createdAt: now,
        updatedAt: now,
      });
      store.members.set(`${tenantId}:${id}`, {
        tenantId,
        userId: id,
        status,
        isTenantAdmin,
        invitedBy: null,
        invitedAt: now,
        joinedAt: status === 'active' ? now : null,
        suspendedAt: status === 'suspended' ? now : null,
        createdAt: now,
        updatedAt: now,
      });
      return id;
    },
    cookieFor: async (userId) =>
      (await issueTestSession(identity.deps, db, { tenantId, userId })).cookieValue,
  };
}

const CSRF = { 'x-requested-with': 'orbit' };

describe('request pipeline: authenticate → tenantContext → routes', () => {
  let f: Fixture;
  beforeAll(async () => {
    f = await createFixture();
  });
  afterAll(() => f.app.close());

  it('public routes need no credential; everything else is 401 without one', async () => {
    expect((await f.app.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);
    const me = await f.app.inject({ method: 'GET', url: '/me' });
    expect(me.statusCode).toBe(401);
    expect(me.json().error).toMatchObject({ code: 'UNAUTHORIZED' });
    expect(me.headers['set-cookie']).toBeUndefined();
  });

  it('a malformed or dead cookie is cleared with the 401', async () => {
    const res = await f.app.inject({
      method: 'GET',
      url: '/me',
      cookies: { orbit_sid: 'garbage' },
    });
    expect(res.statusCode).toBe(401);
    expect(String(res.headers['set-cookie'])).toMatch(/orbit_sid=;/);
  });

  it('a live session cookie reaches /me (authenticated) and member routes; responses are no-store', async () => {
    const bob = f.addUser({ email: 'bob@acme.test' });
    const cookie = await f.cookieFor(bob);
    const me = await f.app.inject({ method: 'GET', url: '/me', cookies: { orbit_sid: cookie } });
    expect(me.statusCode).toBe(200);
    expect(me.json()).toMatchObject({
      user: { id: bob, email: 'bob@acme.test' },
      tenant: { slug: 'acme' },
      membership: { status: 'active', isTenantAdmin: false },
      auth: { kind: 'user' },
    });
    expect(me.headers['cache-control']).toBe('no-store');
    expect(me.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    const groups = await f.app.inject({
      method: 'GET',
      url: '/groups',
      cookies: { orbit_sid: cookie },
    });
    expect(groups.statusCode).toBe(200);
  });

  it('cookie-authenticated mutations require the X-Requested-With header (CSRF baseline); Bearer does not', async () => {
    const alice = f.addUser({ email: 'alice@acme.test', isTenantAdmin: true });
    const cookie = await f.cookieFor(alice);
    const blocked = await f.app.inject({
      method: 'POST',
      url: '/groups',
      cookies: { orbit_sid: cookie },
      payload: { name: 'qa' },
    });
    expect(blocked.statusCode).toBe(403);
    expect(blocked.json().error.details).toEqual({ reason: 'CSRF_HEADER_REQUIRED' });
    const created = await f.app.inject({
      method: 'POST',
      url: '/groups',
      cookies: { orbit_sid: cookie },
      headers: CSRF,
      payload: { name: 'qa' },
    });
    expect(created.statusCode).toBe(201);

    const minted = await f.app.inject({
      method: 'POST',
      url: '/me/api-tokens',
      cookies: { orbit_sid: cookie },
      headers: CSRF,
      payload: { name: 'ci', scopes: ['admin'] },
    });
    expect(minted.statusCode).toBe(201);
    const bearer = minted.json().token as string;
    const viaToken = await f.app.inject({
      method: 'POST',
      url: '/groups',
      headers: { authorization: `Bearer ${bearer}` },
      payload: { name: 'ops' },
    });
    expect(viaToken.statusCode).toBe(201);
    const badBearer = await f.app.inject({
      method: 'GET',
      url: '/me',
      headers: { authorization: 'Bearer nope' },
      cookies: { orbit_sid: cookie },
    });
    expect(badBearer.statusCode).toBe(401); // geçersiz Bearer çereze düşmez
    const tokenMint = await f.app.inject({
      method: 'POST',
      url: '/me/api-tokens',
      headers: { authorization: `Bearer ${bearer}` },
      payload: { name: 'x', scopes: ['read'] },
    });
    expect(tokenMint.statusCode).toBe(403);
    expect(tokenMint.json().error.details).toEqual({ reason: 'SESSION_REQUIRED' });
  });

  it('suspended members can read /me and log out but member routes answer 403 MEMBERSHIP_SUSPENDED', async () => {
    const frank = f.addUser({ email: 'frank@acme.test', status: 'suspended' });
    const cookie = await f.cookieFor(frank);
    const me = await f.app.inject({ method: 'GET', url: '/me', cookies: { orbit_sid: cookie } });
    expect(me.statusCode).toBe(200);
    expect(me.json().membership.status).toBe('suspended');
    const groups = await f.app.inject({
      method: 'GET',
      url: '/groups',
      cookies: { orbit_sid: cookie },
    });
    expect(groups.statusCode).toBe(403);
    expect(groups.json().error.details).toEqual({ reason: 'MEMBERSHIP_SUSPENDED' });
    const logout = await f.app.inject({
      method: 'POST',
      url: '/auth/logout',
      cookies: { orbit_sid: cookie },
      headers: CSRF,
    });
    expect(logout.statusCode).toBe(204);
    expect(String(logout.headers['set-cookie'])).toMatch(/orbit_sid=;/);
    expect(
      (await f.app.inject({ method: 'GET', url: '/me', cookies: { orbit_sid: cookie } }))
        .statusCode,
    ).toBe(401);
  });

  it('admin-only routes: 403 for members, 201 for tenant admins; validation → 422; unknown member → 404', async () => {
    const bob = f.addUser({ email: 'bob2@acme.test' });
    const alice = f.addUser({ email: 'alice2@acme.test', isTenantAdmin: true });
    const bobCookie = await f.cookieFor(bob);
    const aliceCookie = await f.cookieFor(alice);
    const forbidden = await f.app.inject({
      method: 'POST',
      url: '/members/invite',
      cookies: { orbit_sid: bobCookie },
      headers: CSRF,
      payload: { email: 'new@acme.test' },
    });
    expect(forbidden.statusCode).toBe(403);
    const invited = await f.app.inject({
      method: 'POST',
      url: '/members/invite',
      cookies: { orbit_sid: aliceCookie },
      headers: CSRF,
      payload: { email: 'New@Acme.test' },
    });
    expect(invited.statusCode).toBe(201);
    expect(invited.json()).toMatchObject({ status: 'invited', user: { email: 'new@acme.test' } });
    const invalid = await f.app.inject({
      method: 'POST',
      url: '/members/invite',
      cookies: { orbit_sid: aliceCookie },
      headers: CSRF,
      payload: { email: 'not-an-email', extra: 1 },
    });
    expect(invalid.statusCode).toBe(422);
    expect(invalid.json().error.code).toBe('VALIDATION');
    const missing = await f.app.inject({
      method: 'GET',
      url: `/members/${uuidv7()}`,
      cookies: { orbit_sid: aliceCookie },
    });
    expect(missing.statusCode).toBe(404);
    const badId = await f.app.inject({
      method: 'GET',
      url: '/members/not-a-uuid',
      cookies: { orbit_sid: aliceCookie },
    });
    expect(badId.statusCode).toBe(422);
  });

  it('dev login route is not registered when disabled', async () => {
    const res = await f.app.inject({
      method: 'POST',
      url: '/auth/dev/login',
      payload: { tenant: 'acme', email: 'x@acme.test' },
    });
    expect(res.statusCode).toBe(404);
  });
});

describe('dev login + cookie attributes', () => {
  it('dev login sets a Lax/HttpOnly cookie usable on /me; secure mode uses the __Host- name', async () => {
    const f = await createFixture({ devLogin: true });
    const erin = f.addUser({ email: 'erin@acme.test', status: 'invited' });
    const res = await f.app.inject({
      method: 'POST',
      url: '/auth/dev/login',
      payload: { tenant: 'acme', email: 'erin@acme.test' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ userId: erin, tenantId: f.tenantId });
    const setCookie = String(res.headers['set-cookie']);
    expect(setCookie).toMatch(/^orbit_sid=/);
    expect(setCookie).toMatch(/HttpOnly/);
    expect(setCookie).toMatch(/SameSite=Lax/);
    expect(setCookie).toMatch(/Path=\//);
    expect(setCookie).not.toMatch(/Secure/);
    const value = setCookie.split(';')[0]!.slice('orbit_sid='.length);
    const me = await f.app.inject({ method: 'GET', url: '/me', cookies: { orbit_sid: value } });
    expect(me.statusCode).toBe(200);
    expect(me.json().membership.status).toBe('active');
    await f.app.close();

    const secure = await createFixture({ devLogin: true, secure: true });
    secure.addUser({ email: 'erin@acme.test' });
    const s = await secure.app.inject({
      method: 'POST',
      url: '/auth/dev/login',
      payload: { tenant: 'acme', email: 'erin@acme.test' },
    });
    const sc = String(s.headers['set-cookie']);
    expect(sc).toMatch(/^__Host-orbit_sid=/);
    expect(sc).toMatch(/Secure/);
    expect(sc).not.toMatch(/Domain=/);
    await secure.app.close();
  });

  it('OIDC start sets the flow cookie scoped to /auth and redirects to the IdP', async () => {
    const f = await createFixture();
    const res = await f.app.inject({
      method: 'GET',
      url: '/auth/oidc/start?tenant=acme&returnTo=/boards',
    });
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toMatch(/^https:\/\/idp\.test\/authorize\?/);
    const sc = String(res.headers['set-cookie']);
    expect(sc).toMatch(/^orbit_auth=/);
    expect(sc).toMatch(/Path=\/auth/);
    expect(sc).toMatch(/HttpOnly/);
    const unknown = await f.app.inject({ method: 'GET', url: '/auth/oidc/start?tenant=nope' });
    expect(unknown.statusCode).toBe(404);
    const callbackWithoutFlow = await f.app.inject({
      method: 'GET',
      url: '/auth/oidc/callback?code=x&state=y',
    });
    expect(callbackWithoutFlow.statusCode).toBe(302);
    expect(callbackWithoutFlow.headers.location).toBe(
      'http://localhost:3000/login?error=FLOW_INVALID',
    );
    await f.app.close();
  });
});
