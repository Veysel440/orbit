import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createFixture, type Fixture } from './fixture.js';

/**
 * A6a review (security LOW-3, db D3) — `:projectIdOrKey` serbest metin path parametresi: uuid değilse
 * `ProjectsReadPort.findByKey`'e gider. Bugün stub `null` → 404; M1'de port Postgres'e bağlanınca NUL `text`
 * parametresinde 22021 → 500 olurdu (BL-176 sınıfı). Sözleşme: kontrol karakteri / eşsiz surrogate → 422 `VALIDATION`,
 * port'a hiç ulaşmaz.
 */
describe('authz project routes: :projectIdOrKey rejects control characters (A6a review)', () => {
  let f: Fixture;
  let cookie: string;

  beforeAll(async () => {
    f = await createFixture();
    cookie = await f.cookieFor(f.addUser({ email: 'alice@acme.test', isTenantAdmin: true }));
    await f.provision();
  });

  afterAll(() => f.app.close());

  it.each([
    ['NUL', '%00x'],
    ['ESC', 'KEY%1B'],
    // eşsiz surrogate URL'de UTF-8 olarak kodlanamaz (%ED%A0%80 geçersiz UTF-8) → Fastify decode'da 400, şemaya ulaşmaz
  ])('GET /projects/<key with %s>/roles → 422 VALIDATION', async (_, key) => {
    // Act
    const res = await f.app.inject({
      method: 'GET',
      url: `/projects/${key}/roles`,
      headers: { cookie: `orbit_sid=${cookie}` },
    });

    // Assert
    expect({ status: res.statusCode, code: res.json().error?.code }).toEqual({
      status: 422,
      code: 'VALIDATION',
    });
  });
});
