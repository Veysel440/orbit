import { createMemoryCacheStore } from '@orbit/authz';
import { silentLogger, systemClock, uuidv7 } from '@orbit/core';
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

/**
 * A6a · BL-176 (+ K2 / BL-195 adayı): Postgres'in saklayamadığı metin (NUL `\u0000`, eşsiz surrogate `\ud800`) zod'dan
 * geçip DB'de patlıyordu → 500 (`text` 22021, `jsonb` 22P05). Sözleşme: sözleşme şemaları reddeder → 422 VALIDATION,
 * hiçbir satır/outbox yazılmaz. Gerçek Postgres şart: 500'ü üreten sürücü/DB katmanı in-memory fixture'da yok.
 * Tam `buildApp` + dev-login oturumu + CSRF (http.test.ts kalıbı); dosyanın kendi tenant'ı, DB globalSetup'ta sıfırdan.
 */
describe('text Postgres cannot store is rejected with 422, never 500 (real Postgres)', () => {
  const urls = resolveTestDbUrls(API_TEST_DB);
  let db: DbConnection;
  let truth: Sql;
  let app: FastifyInstance;
  const slug = `nul${uuidv7().slice(-8)}`;
  let tenantId: string;
  let session: { cookie: string; csrf: { 'x-csrf-token': string } };

  beforeAll(async () => {
    db = createDb({ url: urls.app, max: 5, applicationName: 'orbit-api-int-text-nul' });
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
    // authz: gerçek DB, cache in-memory (bu dosya Redis'e bağımlı değil)
    const authz = wireAuthz({
      config,
      log: silentLogger,
      identity,
      cache: createMemoryCacheStore(systemClock),
    });
    app = await buildApp({ logger: false, deps: { db, identity, authz, cookies, identityHttp } });
    await app.ready();
    const created = await identity.tenants.create(db, {
      slug,
      name: 'Text NUL',
      admin: { email: `admin-${slug}@example.test`, name: 'Admin' },
    });
    tenantId = created.tenant.id;
    const login = await app.inject({
      method: 'POST',
      url: '/auth/dev/login',
      payload: { tenant: slug, email: `admin-${slug}@example.test` },
    });
    expect(login.statusCode).toBe(200);
    session = {
      cookie: String(login.headers['set-cookie']).split(';')[0]!.slice('orbit_sid='.length),
      csrf: { 'x-csrf-token': login.json().csrfToken as string },
    };
  });

  afterAll(async () => {
    await app.close();
    await db.close();
    await truth.end({ timeout: 5 });
  });

  /** Gövde `JSON.stringify` ile: eşsiz surrogate `\ud800` kaçışı olarak gider (Fastify parse eder → aynı dize). */
  const send = (method: 'POST' | 'PUT' | 'PATCH', url: string, body: object) =>
    app.inject({
      method,
      url,
      cookies: { orbit_sid: session.cookie },
      headers: { ...session.csrf, 'content-type': 'application/json' },
      payload: JSON.stringify(body),
    });

  const outboxCount = async (): Promise<number> => {
    const [row] = await truth<[{ n: number }]>`
      SELECT count(*)::int AS n FROM outbox_events WHERE tenant_id = ${tenantId}`;
    return row.n;
  };

  const expect422 = (response: { statusCode: number; json: () => unknown }) =>
    expect({ status: response.statusCode, body: response.json() }).toMatchObject({
      status: 422,
      body: { error: { code: 'VALIDATION', requestId: expect.any(String) } },
    });

  describe('BL-176', () => {
    it('PUT /permission-schemes/:id/grants with a NUL condition value → 422 VALIDATION and no outbox row', async () => {
      // Arrange — boş scheme (Default'un grant'lerine dokunulmaz)
      const scheme = await send('POST', '/permission-schemes', { name: 'NUL target' });
      expect(scheme.statusCode).toBe(201);
      const before = await outboxCount();

      // Act
      const response = await send('PUT', `/permission-schemes/${scheme.json().id}/grants`, {
        grants: [
          {
            permission: 'issue.edit',
            granteeType: 'assignee',
            condition: [{ field: 'status', in: ['\u0000'] }],
          },
        ],
      });

      // Assert
      expect422(response);
      expect(await outboxCount()).toBe(before);
    });

    it('POST /project-roles with a NUL in the description → 422 VALIDATION and no role row', async () => {
      // Arrange
      const name = `NulRole-${uuidv7().slice(-6)}`;

      // Act
      const response = await send('POST', '/project-roles', { name, description: 'x\u0000y' });

      // Assert
      expect422(response);
      const [row] = await truth<[{ n: number }]>`
        SELECT count(*)::int AS n FROM project_roles WHERE tenant_id = ${tenantId} AND name = ${name}`;
      expect(row.n).toBe(0);
    });

    it('POST /groups with a lone surrogate in the name → 422 VALIDATION and no group row', async () => {
      // Arrange
      const before = await outboxCount();

      // Act
      const response = await send('POST', '/groups', { name: 'grp\ud800' });

      // Assert
      expect422(response);
      const [row] = await truth<[{ n: number }]>`
        SELECT count(*)::int AS n FROM groups WHERE tenant_id = ${tenantId} AND name LIKE 'grp%'`;
      expect({ groups: row.n, outbox: await outboxCount() }).toEqual({ groups: 0, outbox: before });
    });
  });

  describe('K2 (BL-195 candidate): NUL in profile/tenant settings/member search', () => {
    it('PATCH /me with a NUL in locale → 422 VALIDATION', async () => {
      expect422(await send('PATCH', '/me', { locale: 'en\u0000' }));
    });

    it('PATCH /me with a NUL in timezone → 422 VALIDATION', async () => {
      expect422(await send('PATCH', '/me', { timezone: 'UTC\u0000' }));
    });

    it('PATCH /tenant with a NUL in settings.locale → 422 VALIDATION', async () => {
      expect422(await send('PATCH', '/tenant', { settings: { locale: 'tr\u0000' } }));
    });

    it('PATCH /tenant with a NUL in settings.timezone → 422 VALIDATION', async () => {
      expect422(
        await send('PATCH', '/tenant', { settings: { timezone: 'Europe/Istanbul\u0000' } }),
      );
    });

    it('GET /members?q=%00a → 422 VALIDATION', async () => {
      // Arrange / Act
      const response = await app.inject({
        method: 'GET',
        url: '/members?q=%00a',
        cookies: { orbit_sid: session.cookie },
      });

      // Assert
      expect422(response);
    });
  });
});
