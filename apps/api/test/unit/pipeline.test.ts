import { uuidv7 } from '@orbit/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createFixture, type Fixture } from './fixture.js';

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

  it('CSRF (ADR-0005 E1/E2): cookie mutations need X-CSRF-Token = HMAC(sessionId); missing → CSRF_TOKEN_MISSING, wrong → CSRF_TOKEN_INVALID; Bearer and GET/HEAD/OPTIONS are exempt', async () => {
    // Arrange
    const alice = f.addUser({ email: 'alice@acme.test', isTenantAdmin: true });
    const session = await f.sessionFor(alice);
    const other = await f.sessionFor(
      f.addUser({ email: 'mallory@acme.test', isTenantAdmin: true }),
    );

    // Act / Assert — başlık yok → 403 CSRF_TOKEN_MISSING (boş başlık da)
    for (const headers of [{}, { 'x-csrf-token': '' }]) {
      const blocked = await f.app.inject({
        method: 'POST',
        url: '/groups',
        cookies: session.cookies,
        headers,
        payload: { name: 'qa' },
      });
      expect(blocked.statusCode).toBe(403);
      expect(blocked.json().error.details).toEqual({ reason: 'CSRF_TOKEN_MISSING' });
    }
    // kurcalanmış / başka oturumun token'ı → 403 CSRF_TOKEN_INVALID (oturum yine geçerli)
    const flipped = `${session.csrfToken.slice(0, -1)}${session.csrfToken.endsWith('A') ? 'B' : 'A'}`;
    for (const token of [flipped, other.csrfToken, 'x'.repeat(200)]) {
      const invalid = await f.app.inject({
        method: 'POST',
        url: '/groups',
        cookies: session.cookies,
        headers: { 'x-csrf-token': token },
        payload: { name: 'qa' },
      });
      expect(invalid.statusCode).toBe(403);
      expect(invalid.json().error.details).toEqual({ reason: 'CSRF_TOKEN_INVALID' });
    }
    // doğru token → 201
    const created = await f.app.inject({
      method: 'POST',
      url: '/groups',
      cookies: session.cookies,
      headers: session.csrf,
      payload: { name: 'qa' },
    });
    expect(created.statusCode).toBe(201);
    // /me çerezle: csrfToken = oturumun token'ı; opak base64url (43 karakter)
    const me = await f.app.inject({ method: 'GET', url: '/me', cookies: session.cookies });
    expect(me.json().csrfToken).toBe(session.csrfToken);
    expect(me.json().csrfToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(other.csrfToken).not.toBe(session.csrfToken);
    // GET/HEAD/OPTIONS çerezle, başlıksız → geçer (yan etkisiz metotlar muaf)
    for (const method of ['GET', 'HEAD'] as const) {
      const res = await f.app.inject({ method, url: '/groups', cookies: session.cookies });
      expect(res.statusCode, method).toBe(200);
    }
    expect(
      (await f.app.inject({ method: 'OPTIONS', url: '/groups', cookies: session.cookies }))
        .statusCode,
    ).not.toBe(403);

    // Bearer: çerez dikkate alınmaz, CSRF başlığı gerekmez; /me.csrfToken null
    const minted = await f.app.inject({
      method: 'POST',
      url: '/me/api-tokens',
      cookies: session.cookies,
      headers: session.csrf,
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
    const meViaToken = await f.app.inject({
      method: 'GET',
      url: '/me',
      headers: { authorization: `Bearer ${bearer}` },
    });
    expect(meViaToken.json().csrfToken).toBeNull();
    const badBearer = await f.app.inject({
      method: 'GET',
      url: '/me',
      headers: { authorization: 'Bearer nope' },
      cookies: session.cookies,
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

    // logout da mutasyondur: token ister; doğru token ile 204 ve oturum ölünce token işe yaramaz
    const logoutMissing = await f.app.inject({
      method: 'POST',
      url: '/auth/logout',
      cookies: session.cookies,
    });
    expect(logoutMissing.statusCode).toBe(403);
    expect(logoutMissing.json().error.details).toEqual({ reason: 'CSRF_TOKEN_MISSING' });
    const logout = await f.app.inject({
      method: 'POST',
      url: '/auth/logout',
      cookies: session.cookies,
      headers: session.csrf,
    });
    expect(logout.statusCode).toBe(204);
    const afterLogout = await f.app.inject({
      method: 'POST',
      url: '/groups',
      cookies: session.cookies,
      headers: session.csrf,
      payload: { name: 'zombie' },
    });
    expect(afterLogout.statusCode).toBe(401);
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
      headers: f.csrfFor(cookie),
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
      headers: f.csrfFor(bobCookie),
      payload: { email: 'new@acme.test' },
    });
    expect(forbidden.statusCode).toBe(403);
    const invited = await f.app.inject({
      method: 'POST',
      url: '/members/invite',
      cookies: { orbit_sid: aliceCookie },
      headers: f.csrfFor(aliceCookie),
      payload: { email: 'New@Acme.test' },
    });
    expect(invited.statusCode).toBe(201);
    expect(invited.json()).toMatchObject({ status: 'invited', user: { email: 'new@acme.test' } });
    const invalid = await f.app.inject({
      method: 'POST',
      url: '/members/invite',
      cookies: { orbit_sid: aliceCookie },
      headers: f.csrfFor(aliceCookie),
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

  it('BL-07: PATCH /me with avatarUrl "javascript:alert(1)" answers 422 VALIDATION and GET /me still shows avatarUrl null (stored XSS via UserSummary)', async () => {
    // Arrange
    const ava = f.addUser({ email: 'ava-xss@acme.test' });
    const session = await f.sessionFor(ava);

    // Act
    const patched = await f.app.inject({
      method: 'PATCH',
      url: '/me',
      cookies: session.cookies,
      headers: session.csrf,
      payload: { avatarUrl: 'javascript:alert(1)' },
    });

    // Assert — sözleşme reddi (AvatarUrlSchema: yalnızca http/https) ve hiçbir şey saklanmadı
    expect(patched.statusCode).toBe(422);
    expect(patched.json().error.code).toBe('VALIDATION');
    const me = await f.app.inject({ method: 'GET', url: '/me', cookies: session.cookies });
    expect(me.statusCode).toBe(200);
    expect(me.json().user.avatarUrl).toBeNull();
  });

  it('PATCH /me with an https avatarUrl answers 200 and GET /me echoes it', async () => {
    // Arrange
    const ava = f.addUser({ email: 'ava-ok@acme.test' });
    const session = await f.sessionFor(ava);

    // Act
    const patched = await f.app.inject({
      method: 'PATCH',
      url: '/me',
      cookies: session.cookies,
      headers: session.csrf,
      payload: { avatarUrl: 'https://cdn.example/a.png' },
    });

    // Assert
    expect(patched.statusCode).toBe(200);
    expect(patched.json()).toMatchObject({ id: ava, avatarUrl: 'https://cdn.example/a.png' });
    const me = await f.app.inject({ method: 'GET', url: '/me', cookies: session.cookies });
    expect(me.json().user.avatarUrl).toBe('https://cdn.example/a.png');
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
    expect(res.json().csrfToken).toMatch(/^[A-Za-z0-9_-]{43}$/); // E1: dev-login yanıtında CSRF token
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

  // BG-18 koruması: başarı yönlendirmesi `result.value.redirectUrl` yolundan; açık yönlendirme biçimlerinin hepsi
  // WEB_URL kökünde biter (BL-43 yalnızca `/..//evil.example`'ı uçtan uca deniyordu)
  it.each(['//evil.example', '/\\evil.example', 'https://evil.example/x', '/..//evil.example'])(
    'BL-43/BG-18: OIDC callback success redirect stays on WEB_URL root when returnTo is %s (open redirect, CWE-601)',
    async (returnTo) => {
      // Arrange — start → IdP code → callback; flow çerezi start yanıtından
      const f = await createFixture();
      try {
        f.addUser({ email: 'redir@acme.test' });
        const fake = f.oidc;
        const start = await f.app.inject({
          method: 'GET',
          url: `/auth/oidc/start?tenant=acme&returnTo=${encodeURIComponent(returnTo)}`,
        });
        expect(start.statusCode).toBe(302);
        const flowCookie = String(start.headers['set-cookie']).split(';')[0]!;
        expect(flowCookie).toMatch(/^orbit_auth=.+/);
        const flowValue = flowCookie.slice('orbit_auth='.length);
        const state = fake.lastRequest!.state;
        const code = fake.issueCode(
          {
            issuer: 'https://idp.test',
            subject: 'sub-redir',
            email: 'redir@acme.test',
            emailVerified: true,
            name: 'Redir',
            avatarUrl: null,
          },
          state,
        );

        // Act — IdP callback
        const callback = await f.app.inject({
          method: 'GET',
          url: `/auth/oidc/callback?code=${code}&state=${encodeURIComponent(state)}`,
          cookies: { orbit_auth: flowValue },
        });

        // Assert — login gerçekten başarılı (oturum çerezi kuruldu), yönlendirme WEB_URL origin'inde
        expect(callback.statusCode).toBe(302);
        expect(String(callback.headers['set-cookie'])).toMatch(/orbit_sid=[^;]+;/);
        const location = String(callback.headers.location);
        expect(new URL(location).origin).toBe('http://localhost:3000');
        expect(location).toBe('http://localhost:3000/');
      } finally {
        await f.app.close();
      }
    },
  );
});
