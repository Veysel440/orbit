import { createMemoryCacheStore } from '@orbit/authz';
import { silentLogger, systemClock, uuidv7 } from '@orbit/core';
import { createDb, drizzleTx, type DbConnection } from '@orbit/db';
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
 * A6b · BG-30 (K5 → a) — proje şema ataması tavanı gerçek Postgres'te, HTTP yüzeyinden. Bugün tenant admin
 * `PUT /projects/<rastgele uuid>/permission-scheme` ile sınırsız atama yazar (M1'e kadar stub port'ta "bilinen proje" =
 * atamalı uuid → BL-93 yüzeyi + invalidator `gen:p`). Sözleşme: tenant başına 1 000 satır; YENİ atama tavanda →
 * 422 VALIDATION `details.issues[0] = { path: 'projectId', code: 'limit' }`, satır/outbox yazılmaz; var olan atamanın
 * başka şemaya taşınması 200.
 *
 * Tohum: 1 000 satır tek `INSERT … SELECT generate_series` ile, `db.tenant()` içinde uygulama rolüyle (orbit_app, RLS
 * WITH CHECK). Migrator (`truth`) yalnızca doğrulama okuması ve sökümde toplu satırları silmek için. Her test kendi
 * tenant'ında (paralel güvenli); tam `buildApp` + dev-login + CSRF (text-nul.test.ts kalıbı), cache in-memory.
 */

const CAP = 1000;

/** Tohum proje id'leri deterministik: `0199c000-0000-7000-8000-<g hex>` (g = 1…1000). */
const seededProjectId = (g: number): string =>
  `0199c000-0000-7000-8000-${g.toString(16).padStart(12, '0')}`;

const SEED_ASSIGNMENTS_SQL = `
  INSERT INTO project_permission_schemes (tenant_id, project_id, scheme_id, assigned_by, assigned_at)
  SELECT current_setting('app.tenant_id')::uuid,
         ('0199c000-0000-7000-8000-' || lpad(to_hex(g), 12, '0'))::uuid,
         (SELECT id FROM permission_schemes WHERE is_default),
         NULL,
         '2026-09-15T10:00:00Z'::timestamptz
    FROM generate_series(1, ${CAP}) AS g`;

type Session = { cookie: string; csrf: { 'x-csrf-token': string } };

describe('project scheme assignment cap over HTTP on real Postgres (BG-30)', () => {
  const urls = resolveTestDbUrls(API_TEST_DB);
  let db: DbConnection;
  let truth: Sql;
  let app: FastifyInstance;
  let identity: ReturnType<typeof wireIdentity>['identity'];
  const tenants: string[] = [];

  beforeAll(async () => {
    db = createDb({ url: urls.app, max: 5, applicationName: 'orbit-api-int-assignment-limit' });
    truth = postgres(urls.migrator, { max: 1, onnotice: () => undefined });
    const config = loadConfig({
      NODE_ENV: 'test',
      DATABASE_URL: urls.app,
      REDIS_URL: 'redis://localhost:6379',
      AUTH_SECRET: 'integration-test-secret-integration-test-secret',
      AUTH_DEV_LOGIN: 'true',
    });
    const wired = wireIdentity({ config, log: silentLogger, oidc: createFakeOidcPort() });
    identity = wired.identity;
    // authz: gerçek DB, cache in-memory (bu dosya Redis'e bağımlı değil)
    const authz = wireAuthz({
      config,
      log: silentLogger,
      identity,
      cache: createMemoryCacheStore(systemClock),
    });
    app = await buildApp({
      logger: false,
      deps: { db, identity, authz, cookies: wired.cookies, identityHttp: wired.identityHttp },
    });
    await app.ready();
  });

  afterAll(async () => {
    // toplu tohum satırları (migrator: yalnızca söküm); tenant satırı diğer api int dosyaları gibi kalır
    // (test DB'si globalSetup'ta her koşuda sıfırdan kurulur)
    for (const tenantId of tenants) {
      await truth`DELETE FROM project_permission_schemes WHERE tenant_id = ${tenantId}`;
    }
    await app.close();
    await db.close();
    await truth.end({ timeout: 5 });
  });

  /** Kendi tenant'ı + tenant admin oturumu + ikinci şema + 1 000 atama (uygulama rolüyle). */
  async function tenantAtCap(): Promise<{
    tenantId: string;
    admin: Session;
    defaultSchemeId: string;
    otherSchemeId: string;
  }> {
    const slug = `cap${uuidv7().slice(-8)}`;
    const created = await identity.tenants.create(db, {
      slug,
      name: 'Assignment Cap',
      admin: { email: `admin-${slug}@example.test`, name: 'Admin' },
    });
    const tenantId = created.tenant.id;
    tenants.push(tenantId);
    const login = await app.inject({
      method: 'POST',
      url: '/auth/dev/login',
      payload: { tenant: slug, email: `admin-${slug}@example.test` },
    });
    expect(login.statusCode).toBe(200);
    const admin: Session = {
      cookie: String(login.headers['set-cookie']).split(';')[0]!.slice('orbit_sid='.length),
      csrf: { 'x-csrf-token': login.json().csrfToken as string },
    };
    const schemes = await send(admin, 'GET', '/permission-schemes');
    const defaultSchemeId = schemes.json().find((s: { isDefault: boolean }) => s.isDefault)
      .id as string;
    const other = await send(admin, 'POST', '/permission-schemes', { name: 'Second' });
    expect(other.statusCode).toBe(201);
    await db.tenant(tenantId, (tx) => drizzleTx(tx).execute(SEED_ASSIGNMENTS_SQL));
    expect(await assignmentCount(tenantId)).toBe(CAP);
    return { tenantId, admin, defaultSchemeId, otherSchemeId: other.json().id as string };
  }

  const send = (session: Session, method: 'GET' | 'POST' | 'PUT', url: string, body?: object) =>
    app.inject({
      method,
      url,
      cookies: { orbit_sid: session.cookie },
      headers: method === 'GET' ? {} : session.csrf,
      ...(body ? { payload: body } : {}),
    });

  const assignmentCount = async (tenantId: string, projectId?: string): Promise<number> => {
    const [row] = await truth<[{ n: number }]>`
      SELECT count(*)::int AS n FROM project_permission_schemes
       WHERE tenant_id = ${tenantId} ${projectId ? truth`AND project_id = ${projectId}` : truth``}`;
    return row.n;
  };

  const outboxCount = async (tenantId: string): Promise<number> => {
    const [row] = await truth<[{ n: number }]>`
      SELECT count(*)::int AS n FROM outbox_events WHERE tenant_id = ${tenantId}`;
    return row.n;
  };

  it('at 1 000 assignments, PUT /projects/<new uuid>/permission-scheme → 422 VALIDATION (issue projectId/limit); no row, no outbox event', async () => {
    // Arrange
    const t = await tenantAtCap();
    const projectId = uuidv7();
    const outboxBefore = await outboxCount(t.tenantId);

    // Act
    const res = await send(t.admin, 'PUT', `/projects/${projectId}/permission-scheme`, {
      schemeId: t.otherSchemeId,
    });

    // Assert
    expect({ status: res.statusCode, body: res.json() }).toEqual({
      status: 422,
      body: {
        error: {
          code: 'VALIDATION',
          message: expect.any(String),
          details: {
            issues: [{ path: 'projectId', code: 'limit', message: expect.any(String) }],
          },
          requestId: res.headers['x-request-id'],
        },
      },
    });
    expect({
      newRow: await assignmentCount(t.tenantId, projectId),
      total: await assignmentCount(t.tenantId),
      outbox: await outboxCount(t.tenantId),
    }).toEqual({ newRow: 0, total: CAP, outbox: outboxBefore });
  });

  it('at 1 000 assignments, moving an assigned project to another scheme → 200 and the row count stays 1 000', async () => {
    // Arrange
    const t = await tenantAtCap();
    const projectId = seededProjectId(1);

    // Act
    const res = await send(t.admin, 'PUT', `/projects/${projectId}/permission-scheme`, {
      schemeId: t.otherSchemeId,
    });

    // Assert
    expect({ status: res.statusCode, body: res.json() }).toEqual({
      status: 200,
      body: { schemeId: t.otherSchemeId, inherited: false },
    });
    expect(await assignmentCount(t.tenantId)).toBe(CAP);
  });
});
