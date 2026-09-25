import { uuidv7 } from '@orbit/core';
import type { DbConnection } from '@orbit/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createFixture, type Fixture } from './fixture.js';

/**
 * A3 · BL-144 / K-20: L1'den cevaplanan authz okuma uçları tenant tx'i AÇMAZ (bugün boş `BEGIN · set_config ·
 * COMMIT` açılıyor; ölçüm tur-4 D-02). `db.tenant` casusu her çağrıyı çağıran yığına göre sınıflar: authz
 * modülünden (`packages/modules/authz/src/…` — route'un `withCtx`'i ya da tembel bağlamın `withTx`'i) gelenler
 * sayılır; kimlik doğrulama hattının salt-okunur oturum sorgusu (identity) sayılmaz. İlk (soğuk) istek pozitif
 * kontroldür: sınıflandırıcı authz tx'ini gerçekten görüyor.
 */
const AUTHZ_SOURCE = /packages[\\/]modules[\\/]authz[\\/]src[\\/]/;

function spyTenantTx(db: DbConnection): { authzTx(): number } {
  const original = db.tenant.bind(db);
  let fromAuthz = 0;
  db.tenant = ((...args: Parameters<DbConnection['tenant']>) => {
    if (AUTHZ_SOURCE.test(new Error().stack ?? '')) fromAuthz += 1;
    return original(...args);
  }) as DbConnection['tenant'];
  return { authzTx: () => fromAuthz };
}

describe('authz read routes: no tenant tx when L1 is warm (BL-144 · K-20)', () => {
  let f: Fixture;
  let spy: ReturnType<typeof spyTenantTx>;
  let bobCookie: string;

  beforeAll(async () => {
    f = await createFixture();
    await f.provision();
    bobCookie = await f.cookieFor(f.addUser({ email: 'bob@acme.test' }));
    spy = spyTenantTx(f.db);
  });

  afterAll(() => f.app.close());

  /** Tek isteğin açtığı authz tx sayısı + yanıt. */
  async function measured(
    url: string,
    cookie = bobCookie,
  ): Promise<{ status: number; body: unknown; tx: number }> {
    const before = spy.authzTx();
    const res = await f.app.inject({
      method: 'GET',
      url,
      headers: { cookie: `orbit_sid=${cookie}` },
    });
    return { status: res.statusCode, body: res.json(), tx: spy.authzTx() - before };
  }

  it('GET /projects/:uuid/permissions/me: the cold request opens one tx, the warm one opens none and answers the same', async () => {
    // Arrange
    const url = `/projects/${uuidv7()}/permissions/me`;
    const cold = await measured(url);

    // Act
    const warm = await measured(url);

    // Assert
    expect(cold).toMatchObject({ status: 200, tx: 1 });
    expect(warm).toEqual({ status: 200, body: cold.body, tx: 0 });
  });

  it('GET /me/browsable-projects: the cold request opens one tx, the warm one opens none and answers the same', async () => {
    // Arrange: taze kullanıcı → soğuk L1 anahtarı (dosyadaki diğer testlerden bağımsız)
    const cookie = await f.cookieFor(f.addUser({ email: `b-${uuidv7().slice(-6)}@acme.test` }));
    const cold = await measured('/me/browsable-projects', cookie);

    // Act
    const warm = await measured('/me/browsable-projects', cookie);

    // Assert
    expect(cold).toMatchObject({ status: 200, tx: 1 });
    expect(warm).toEqual({ status: 200, body: cold.body, tx: 0 });
  });

  it('GET /permissions (static catalog): a repeated request opens no tenant tx and answers the same', async () => {
    // Arrange
    const first = await measured('/permissions');

    // Act
    const second = await measured('/permissions');

    // Assert
    expect(second).toEqual({ status: 200, body: first.body, tx: 0 });
  });
});
