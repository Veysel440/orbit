import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createFixture, type Fixture } from './fixture.js';

/**
 * BL-48 HTTP yüzeyi: `GET /me/api-tokens` iptal edilmiş token'ları döndürmez (liste "aktif token"
 * listesidir; ADR-0007 "≤ 50" sınırı da yalnızca aktifler için anlamlı).
 * `apps/api/test/integration/hardening.test.ts:297-300` yalnızca aktif token adlarını arar → etkilenmez.
 */
describe('GET /me/api-tokens', () => {
  let f: Fixture;

  beforeAll(async () => {
    f = await createFixture();
  });
  afterAll(() => f.app.close());

  it('lists only active tokens: a revoked token is gone from the response', async () => {
    // Arrange
    const userId = f.addUser({ email: 'tokens@acme.test' });
    const session = await f.sessionFor(userId);
    const mint = async (name: string) => {
      const response = await f.app.inject({
        method: 'POST',
        url: '/me/api-tokens',
        cookies: session.cookies,
        headers: session.csrf,
        payload: { name, scopes: ['read'] },
      });
      expect(response.statusCode).toBe(201);
      return response.json() as { id: string; name: string };
    };
    const kept = await mint('kept');
    const revoked = await mint('revoked');

    // Act
    const deletion = await f.app.inject({
      method: 'DELETE',
      url: `/me/api-tokens/${revoked.id}`,
      cookies: session.cookies,
      headers: session.csrf,
    });
    const listing = await f.app.inject({
      method: 'GET',
      url: '/me/api-tokens',
      cookies: session.cookies,
    });

    // Assert
    expect(deletion.statusCode).toBe(204);
    const tokens = listing.json() as Array<Record<string, unknown>>;
    expect(tokens.map((token) => token['id'])).toEqual([kept.id]);
    // BL-170: `revokedAt` sözleşmeden kalktı — yanıt anahtar kümesi pinlenir (tip düzeyi tek başına yetmez)
    expect(Object.keys(tokens[0] ?? {}).sort()).toEqual([
      'createdAt',
      'expiresAt',
      'id',
      'lastUsedAt',
      'name',
      'prefix',
      'scopes',
    ]);
  });
});
