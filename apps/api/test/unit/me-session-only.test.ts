import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createFixture, type Fixture } from './fixture.js';

/**
 * BL-69 (K-06) — `PATCH /me` ve `GET /me/sessions` yalnızca oturum (çerez): Bearer token → 403
 * `details.reason = 'SESSION_REQUIRED'`, scope fark etmez (plan §9.2 "(session)"). Sızan `read` token oturum
 * listesini (IP, UA) okuyamaz; `write`/`admin` token profili değiştiremez. Gerçek PG/Redis karşılığı:
 * apps/api/test/integration/hardening.test.ts "(session-only)".
 */
describe('session-only /me endpoints (BL-69)', () => {
  let f: Fixture;
  let session: Awaited<ReturnType<Fixture['sessionFor']>>;
  const tokens: Record<'read' | 'write' | 'admin', string> = { read: '', write: '', admin: '' };

  beforeAll(async () => {
    f = await createFixture();
    const alice = f.addUser({ email: 'alice@acme.test', isTenantAdmin: true });
    session = await f.sessionFor(alice);
    for (const scope of ['read', 'write', 'admin'] as const) {
      const minted = await f.app.inject({
        method: 'POST',
        url: '/me/api-tokens',
        cookies: session.cookies,
        headers: session.csrf,
        payload: { name: `so-${scope}`, scopes: [scope] },
      });
      expect(minted.statusCode).toBe(201);
      tokens[scope] = minted.json().token as string;
    }
  });
  afterAll(() => f.app.close());

  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

  it.each(['read', 'write', 'admin'] as const)(
    'a Bearer token with the %s scope gets 403 SESSION_REQUIRED on PATCH /me and the name is unchanged',
    async (scope) => {
      // Arrange
      const before = await f.app.inject({ method: 'GET', url: '/me', cookies: session.cookies });

      // Act
      const response = await f.app.inject({
        method: 'PATCH',
        url: '/me',
        headers: bearer(tokens[scope]),
        payload: { name: `Renamed by ${scope}` },
      });

      // Assert
      expect(response.statusCode).toBe(403);
      expect(response.json().error).toMatchObject({
        code: 'FORBIDDEN',
        details: { reason: 'SESSION_REQUIRED' },
        requestId: expect.any(String),
      });
      const after = await f.app.inject({ method: 'GET', url: '/me', cookies: session.cookies });
      expect(after.json().user.name).toBe(before.json().user.name);
    },
  );

  it.each(['read', 'write', 'admin'] as const)(
    'a Bearer token with the %s scope gets 403 SESSION_REQUIRED on GET /me/sessions (no session list leaks)',
    async (scope) => {
      // Arrange + Act
      const response = await f.app.inject({
        method: 'GET',
        url: '/me/sessions',
        headers: bearer(tokens[scope]),
      });

      // Assert
      expect(response.statusCode).toBe(403);
      expect(response.json().error).toMatchObject({
        code: 'FORBIDDEN',
        details: { reason: 'SESSION_REQUIRED' },
      });
      expect(response.body).not.toContain(session.sessionId);
    },
  );

  it('the cookie session still lists its sessions (200) with the current one marked', async () => {
    // Arrange + Act
    const response = await f.app.inject({
      method: 'GET',
      url: '/me/sessions',
      cookies: session.cookies,
    });

    // Assert
    expect(response.statusCode).toBe(200);
    const current = (response.json() as Array<{ id: string; current: boolean }>).filter(
      (s) => s.current,
    );
    expect(current.map((s) => s.id)).toEqual([session.sessionId]);
  });

  it('the cookie session with a CSRF header still updates the profile (200)', async () => {
    // Arrange + Act
    const response = await f.app.inject({
      method: 'PATCH',
      url: '/me',
      cookies: session.cookies,
      headers: session.csrf,
      payload: { name: 'Alice Session' },
    });

    // Assert
    expect(response.statusCode).toBe(200);
    expect(response.json().name).toBe('Alice Session');
  });
});

/**
 * BG-45 → K-06 genişletme — token ÜRETEN uçlar (`POST /me/api-tokens`, `POST /service-accounts/:userId/api-tokens`)
 * route düzeyinde yalnızca oturum: Bearer → 403 `SESSION_REQUIRED`, gövde doğrulamasından ÖNCE (geçersiz gövde de
 * 422 değil 403 — Bearer'a şema hatası üzerinden uç yüzeyi/kehanet yok). Token listeleme ve iptal Bearer'a açık kalır.
 */
describe('token minting endpoints are session-only before body validation (BG-45)', () => {
  let f: Fixture;
  let session: Awaited<ReturnType<Fixture['sessionFor']>>;
  let aliceId: string;
  let svcId: string;
  const tokens: Record<'read' | 'write' | 'admin', string> = { read: '', write: '', admin: '' };

  const mintWithSession = async (name: string, scopes: string[]) => {
    const response = await f.app.inject({
      method: 'POST',
      url: '/me/api-tokens',
      cookies: session.cookies,
      headers: session.csrf,
      payload: { name, scopes },
    });
    expect(response.statusCode).toBe(201);
    return response.json() as { id: string; token: string };
  };

  beforeAll(async () => {
    f = await createFixture();
    aliceId = f.addUser({ email: 'alice@acme.test', isTenantAdmin: true });
    session = await f.sessionFor(aliceId);
    for (const scope of ['read', 'write', 'admin'] as const) {
      tokens[scope] = (await mintWithSession(`bg45-${scope}`, [scope])).token;
    }
    const svc = await f.app.inject({
      method: 'POST',
      url: '/service-accounts',
      cookies: session.cookies,
      headers: session.csrf,
      payload: { name: 'ci-bot' },
    });
    expect(svc.statusCode).toBe(201);
    svcId = (svc.json() as { user: { id: string } }).user.id;
  });
  afterAll(() => f.app.close());

  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
  const activeTokenCount = () =>
    [...f.store.apiTokens.values()].filter((t) => t.revokedAt === null).length;

  const ENDPOINTS = ['POST /me/api-tokens', 'POST /service-accounts/:userId/api-tokens'] as const;
  const urlOf = (endpoint: (typeof ENDPOINTS)[number]) =>
    endpoint === 'POST /me/api-tokens' ? '/me/api-tokens' : `/service-accounts/${svcId}/api-tokens`;
  const SCOPES = ['read', 'write', 'admin'] as const;
  const cases = (body: string) =>
    ENDPOINTS.flatMap((endpoint) => SCOPES.map((scope) => [body, endpoint, scope] as const));

  it.each([...cases('{}'), ...cases('superuser scope')])(
    'Bearer with body %s on %s (%s scope) → 403 SESSION_REQUIRED, not 422',
    async (body, endpoint, scope) => {
      // Arrange
      const payload = body === '{}' ? {} : { name: 'x', scopes: ['superuser'] };
      const before = activeTokenCount();

      // Act
      const response = await f.app.inject({
        method: 'POST',
        url: urlOf(endpoint),
        headers: bearer(tokens[scope]),
        payload,
      });

      // Assert
      expect({ status: response.statusCode, error: response.json().error }).toMatchObject({
        status: 403,
        error: { code: 'FORBIDDEN', details: { reason: 'SESSION_REQUIRED' } },
      });
      expect(activeTokenCount()).toBe(before);
    },
  );

  it.each(cases('valid'))(
    'Bearer with a %s body on %s (%s scope) → 403 SESSION_REQUIRED and nothing is minted',
    async (_, endpoint, scope) => {
      // Arrange
      const before = activeTokenCount();

      // Act
      const response = await f.app.inject({
        method: 'POST',
        url: urlOf(endpoint),
        headers: bearer(tokens[scope]),
        payload: { name: 'escalate', scopes: ['admin'] },
      });

      // Assert
      expect(response.statusCode).toBe(403);
      expect(response.json().error.details).toEqual({ reason: 'SESSION_REQUIRED' });
      expect(activeTokenCount()).toBe(before);
    },
  );

  it("a read-scope Bearer asking POST /me/api-tokens for a 'write' token gets 403 SESSION_REQUIRED and the token count is unchanged (no scope escalation)", async () => {
    // Arrange
    const before = activeTokenCount();

    // Act
    const response = await f.app.inject({
      method: 'POST',
      url: '/me/api-tokens',
      headers: bearer(tokens.read),
      payload: { name: 'upgrade', scopes: ['write'] },
    });

    // Assert
    expect(response.statusCode).toBe(403);
    expect(response.json().error.details).toEqual({ reason: 'SESSION_REQUIRED' });
    expect(activeTokenCount()).toBe(before);
  });

  it('GET /me/api-tokens stays open to a read-scope Bearer (200)', async () => {
    // Arrange + Act
    const response = await f.app.inject({
      method: 'GET',
      url: '/me/api-tokens',
      headers: bearer(tokens.read),
    });

    // Assert
    expect(response.statusCode).toBe(200);
    expect((response.json() as Array<{ name: string }>).map((t) => t.name)).toContain('bg45-read');
  });

  it('DELETE /me/api-tokens/:id stays open to a write-scope Bearer (204) and revokes the token', async () => {
    // Arrange
    const victim = await mintWithSession('bg45-victim', ['read']);

    // Act
    const response = await f.app.inject({
      method: 'DELETE',
      url: `/me/api-tokens/${victim.id}`,
      headers: bearer(tokens.write),
    });

    // Assert
    expect(response.statusCode).toBe(204);
    expect(f.store.apiTokens.get(victim.id)?.revokedAt).not.toBeNull();
  });
});
