import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createFixture, type Fixture } from './fixture.js';

/**
 * Güvenlik MEDIUM (BL-55 yan yolu) — `PATCH /members/:userId { status: 'active' }` davetliyi login beklemeden
 * aktifleştirip gerçek profili açığa çıkarıyordu. `invited → active` yalnızca login / `members.activate` (seed/CLI)
 * yolundan: HTTP'de 422 `VALIDATION`, satır `invited` kalır. Yalnızca `isTenantAdmin` değişikliği serbest.
 */
describe('PATCH /members/:userId on an invitee', () => {
  let f: Fixture;
  let admin: Awaited<ReturnType<Fixture['sessionFor']>>;
  let inviteeId: string;

  beforeEach(async () => {
    f = await createFixture();
    admin = await f.sessionFor(f.addUser({ email: 'alice@acme.test', isTenantAdmin: true }));
    inviteeId = f.addUser({ email: 'erin@acme.test', status: 'invited' });
  });
  afterEach(() => f.app.close());

  const patch = (payload: object) =>
    f.app.inject({
      method: 'PATCH',
      url: `/members/${inviteeId}`,
      cookies: admin.cookies,
      headers: admin.csrf,
      payload,
    });

  it("status 'active' → 422 VALIDATION with requestId; the membership stays invited", async () => {
    // Arrange + Act
    const response = await patch({ status: 'active' });

    // Assert
    expect(response.statusCode).toBe(422);
    expect(response.json().error).toMatchObject({
      code: 'VALIDATION',
      requestId: expect.any(String),
    });
    expect(f.store.members.get(`${f.tenantId}:${inviteeId}`)?.status).toBe('invited');
  });

  it('isTenantAdmin alone → 200; the membership stays invited with the flag set', async () => {
    // Arrange + Act
    const response = await patch({ isTenantAdmin: true });

    // Assert
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ status: 'invited', isTenantAdmin: true });
    expect(f.store.members.get(`${f.tenantId}:${inviteeId}`)).toMatchObject({
      status: 'invited',
      isTenantAdmin: true,
    });
  });
});
