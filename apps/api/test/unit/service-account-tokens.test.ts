import { uuidv7 } from '@orbit/core';
import { beforeEach, afterEach, describe, expect, it } from 'vitest';

import { createFixture, type Fixture } from './fixture.js';

/**
 * BL-70 (K-07) — `/service-accounts/:userId/api-tokens*` hedefin servis hesabı olduğunu doğrular:
 *  - tenant admin değil → 403 `TENANT_ADMIN_REQUIRED` (admin denetimi hedef denetiminden önce)
 *  - admin ama `:userId` servis hesabı değil (insan üye — admin'in kendisi dahil) ya da üye değil → 404
 *  - `DELETE …/api-tokens/:id`'de token `:userId`'ye ait değilse → 404 ve token yerinde kalır
 * Bugün list/revoke `kind`'ı ve `:userId`'yi yok sayıyor: admin insan üyenin token meta verisini listeler, kendine
 * servis yolundan token üretir, başka hesabın token'ını yanlış yoldan iptal eder.
 */
describe('service account token endpoints target only service accounts (BL-70)', () => {
  let f: Fixture;
  let admin: Awaited<ReturnType<Fixture['sessionFor']>>;
  let adminId: string;
  let humanId: string;
  let human: Awaited<ReturnType<Fixture['sessionFor']>>;

  beforeEach(async () => {
    f = await createFixture();
    adminId = f.addUser({ email: 'alice@acme.test', isTenantAdmin: true });
    humanId = f.addUser({ email: 'bob@acme.test' });
    admin = await f.sessionFor(adminId);
    human = await f.sessionFor(humanId);
  });
  afterEach(() => f.app.close());

  const asAdmin = (method: 'GET' | 'POST' | 'DELETE', url: string, payload?: object) =>
    f.app.inject({
      method,
      url,
      cookies: admin.cookies,
      headers: method === 'GET' ? {} : admin.csrf,
      ...(payload ? { payload } : {}),
    });

  const createServiceAccount = async (name: string) => {
    const response = await asAdmin('POST', '/service-accounts', { name });
    expect(response.statusCode).toBe(201);
    return (response.json() as { user: { id: string } }).user.id;
  };

  const mintFor = async (serviceId: string, name: string) => {
    const response = await asAdmin('POST', `/service-accounts/${serviceId}/api-tokens`, {
      name,
      scopes: ['read'],
    });
    expect(response.statusCode).toBe(201);
    return (response.json() as { id: string }).id;
  };

  const listedIds = async (serviceId: string) =>
    (
      (await asAdmin('GET', `/service-accounts/${serviceId}/api-tokens`)).json() as Array<{
        id: string;
      }>
    ).map((t) => t.id);

  it('happy path: an admin lists (200), mints (201) and revokes (204) a service account token', async () => {
    // Arrange
    const svc = await createServiceAccount('ci-bot');

    // Act
    const minted = await asAdmin('POST', `/service-accounts/${svc}/api-tokens`, {
      name: 'ci',
      scopes: ['write'],
    });
    const tokenId = (minted.json() as { id: string }).id;
    const listed = await asAdmin('GET', `/service-accounts/${svc}/api-tokens`);
    const revoked = await asAdmin('DELETE', `/service-accounts/${svc}/api-tokens/${tokenId}`);

    // Assert
    expect({
      minted: minted.statusCode,
      listed: listed.statusCode,
      listedIds: (listed.json() as Array<{ id: string }>).map((t) => t.id),
      revoked: revoked.statusCode,
      after: await listedIds(svc),
    }).toEqual({ minted: 201, listed: 200, listedIds: [tokenId], revoked: 204, after: [] });
  });

  it("a non-admin member listing a service account's tokens gets 403 TENANT_ADMIN_REQUIRED", async () => {
    // Arrange
    const svc = await createServiceAccount('ci-bot');

    // Act
    const response = await f.app.inject({
      method: 'GET',
      url: `/service-accounts/${svc}/api-tokens`,
      cookies: human.cookies,
    });

    // Assert
    expect(response.statusCode).toBe(403);
    expect(response.json().error.details).toEqual({ reason: 'TENANT_ADMIN_REQUIRED' });
  });

  it('a non-admin member listing its own id through the service-account path gets 403 TENANT_ADMIN_REQUIRED', async () => {
    // Arrange + Act — bugün `forUserId === actor` dalı admin denetimini atlıyor (200)
    const response = await f.app.inject({
      method: 'GET',
      url: `/service-accounts/${humanId}/api-tokens`,
      cookies: human.cookies,
    });

    // Assert
    expect(response.statusCode).toBe(403);
    expect(response.json().error.details).toEqual({ reason: 'TENANT_ADMIN_REQUIRED' });
  });

  it('a non-admin member minting for a service account gets 403 TENANT_ADMIN_REQUIRED', async () => {
    // Arrange
    const svc = await createServiceAccount('ci-bot');

    // Act
    const response = await f.app.inject({
      method: 'POST',
      url: `/service-accounts/${svc}/api-tokens`,
      cookies: human.cookies,
      headers: human.csrf,
      payload: { name: 'x', scopes: ['read'] },
    });

    // Assert
    expect(response.statusCode).toBe(403);
    expect(response.json().error.details).toEqual({ reason: 'TENANT_ADMIN_REQUIRED' });
  });

  it("an admin listing a human member's tokens through the service-account path gets 404 and no token metadata", async () => {
    // Arrange — insanın kendi (/me) token'ı
    const mine = await f.app.inject({
      method: 'POST',
      url: '/me/api-tokens',
      cookies: human.cookies,
      headers: human.csrf,
      payload: { name: 'bob-laptop', scopes: ['read'] },
    });
    expect(mine.statusCode).toBe(201);

    // Act
    const response = await asAdmin('GET', `/service-accounts/${humanId}/api-tokens`);

    // Assert
    expect(response.statusCode).toBe(404);
    expect(response.json().error.code).toBe('NOT_FOUND');
    expect(response.body).not.toContain('bob-laptop');
  });

  it('an admin listing tokens of a user id that is not a member gets 404', async () => {
    // Arrange + Act
    const response = await asAdmin('GET', `/service-accounts/${uuidv7()}/api-tokens`);

    // Assert
    expect(response.statusCode).toBe(404);
    expect(response.json().error.code).toBe('NOT_FOUND');
  });

  it('an admin minting for its own id through the service-account path gets 404 and no token is created', async () => {
    // Arrange + Act — bugün 201: admin kendine servis yolundan token üretiyor
    const response = await asAdmin('POST', `/service-accounts/${adminId}/api-tokens`, {
      name: 'sneaky',
      scopes: ['admin'],
    });

    // Assert
    expect(response.statusCode).toBe(404);
    expect([...f.store.apiTokens.values()].filter((t) => t.userId === adminId)).toEqual([]);
  });

  it('an admin minting for a human member through the service-account path gets 404', async () => {
    // Arrange + Act
    const response = await asAdmin('POST', `/service-accounts/${humanId}/api-tokens`, {
      name: 'x',
      scopes: ['read'],
    });

    // Assert
    expect(response.statusCode).toBe(404);
    expect(response.json().error.code).toBe('NOT_FOUND');
  });

  it('an admin minting for a user id that is not a member gets 404', async () => {
    // Arrange + Act
    const response = await asAdmin('POST', `/service-accounts/${uuidv7()}/api-tokens`, {
      name: 'x',
      scopes: ['read'],
    });

    // Assert
    expect(response.statusCode).toBe(404);
  });

  it("an admin revoking service account B's token through service account A's path gets 404 and B's token stays listed", async () => {
    // Arrange
    const svcA = await createServiceAccount('bot-a');
    const svcB = await createServiceAccount('bot-b');
    const tokenOfB = await mintFor(svcB, 'b-token');

    // Act
    const response = await asAdmin('DELETE', `/service-accounts/${svcA}/api-tokens/${tokenOfB}`);

    // Assert
    expect(response.statusCode).toBe(404);
    expect(await listedIds(svcB)).toEqual([tokenOfB]);
  });

  it("an admin revoking a human's /me token through a service account path gets 404 and the token is not revoked", async () => {
    // Arrange
    const svc = await createServiceAccount('ci-bot');
    const mine = await f.app.inject({
      method: 'POST',
      url: '/me/api-tokens',
      cookies: human.cookies,
      headers: human.csrf,
      payload: { name: 'bob-laptop', scopes: ['read'] },
    });
    const humanTokenId = (mine.json() as { id: string }).id;

    // Act
    const response = await asAdmin('DELETE', `/service-accounts/${svc}/api-tokens/${humanTokenId}`);

    // Assert
    expect(response.statusCode).toBe(404);
    expect(f.store.apiTokens.get(humanTokenId)?.revokedAt).toBeNull();
  });
});
