import { createRedisCacheStore, type AuthzCacheStore } from '@orbit/authz';
import { silentLogger, uuidv7 } from '@orbit/core';
import { createDb, type DbConnection } from '@orbit/db';
import { resolveTestDbUrls, resolveTestRedisUrl } from '@orbit/db/testing';
import { createFakeOidcPort } from '@orbit/identity/testing';
import type { FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildApp } from '../../src/app.js';
import { createApiRedis, wireAuthz } from '../../src/authz.js';
import { loadConfig } from '../../src/config.js';
import { wireIdentity } from '../../src/identity.js';
import { API_TEST_DB } from './global-setup.js';

/**
 * A3 · K-19 / BL-93 — üretim kablolaması (`wireAuthz` → public `createStubProjectsPort()`) gerçek Postgres +
 * gerçek Redis üzerinde. Kimlikli DoS vektörü: aktif üye rastgele `projectId` ile `GET /projects/<uuid>/permissions/me`
 * → A3 öncesi her istek `gen:p` (TTL 30 gün) + `eff` anahtarı yazıyordu. Karar: stub projeyi yalnızca scheme ataması varsa
 * bilir → bilinmeyen uuid gen/L2 yazmaz; yanıt değişmez. Anahtarlar test ön ekiyle izole (paralel ölçümlerden ayrı):
 * authz'nin kendi ön eki (`orbit:authz`) sarmalayıcı depo ile `orbit-test:<uuidv7>:` altına taşınır.
 */
function prefixedStore(inner: AuthzCacheStore, prefix: string): AuthzCacheStore {
  const k = (key: string) => `${prefix}${key}`;
  return {
    mget: (keys) => inner.mget(keys.map(k)),
    set: (key, value, ttlSec) => inner.set(k(key), value, ttlSec),
    setMany: (entries) => inner.setMany(entries.map((entry) => ({ ...entry, key: k(entry.key) }))),
    setIfAbsent: (key, value, ttlSec) => inner.setIfAbsent(k(key), value, ttlSec),
    readWithGens: (dataKey, genKeys) => inner.readWithGens(k(dataKey), genKeys.map(k)),
  };
}

type Session = { cookie: string; csrf: { 'x-csrf-token': string } };

describe('authz stub projects port: "known iff assigned" on real Postgres + Redis (K-19 · BL-93)', () => {
  const urls = resolveTestDbUrls(API_TEST_DB);
  const config = loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: urls.app,
    REDIS_URL: resolveTestRedisUrl(),
    REDIS_COMMAND_TIMEOUT_MS: '500', // hardening.test ile aynı gerekçe (Docker Redis; prod 50 ms CI'da kırılgan)
    AUTH_SECRET: 'integration-test-secret-integration-test-secret',
    AUTH_DEV_LOGIN: 'true',
  });
  const prefix = `orbit-test:${uuidv7()}:`;
  const slug = `stb${uuidv7().slice(-8)}`;

  let db: DbConnection;
  let redis: Redis;
  let app: FastifyInstance;
  let admin: Session;
  let member: Session;
  let defaultSchemeId: string;

  const login = async (email: string): Promise<Session> => {
    const res = await app.inject({
      method: 'POST',
      url: '/auth/dev/login',
      payload: { tenant: slug, email },
    });
    expect(res.statusCode).toBe(200);
    const cookie = String(res.headers['set-cookie']).split(';')[0]!.slice('orbit_sid='.length);
    return { cookie, csrf: { 'x-csrf-token': res.json().csrfToken as string } };
  };

  const as = (session: Session, method: 'GET' | 'PUT' | 'POST', url: string, payload?: object) =>
    app.inject({
      method,
      url,
      cookies: { orbit_sid: session.cookie },
      headers: method === 'GET' ? {} : session.csrf,
      ...(payload ? { payload } : {}),
    });

  const countKeys = async (kind: 'gen' | 'gen:p' | 'eff'): Promise<number> => {
    let found = 0;
    let cursor = '0';
    do {
      const [next, batch] = await redis.scan(
        cursor,
        'MATCH',
        `${prefix}orbit:authz:${kind}:*`,
        'COUNT',
        500,
      );
      cursor = next;
      found += batch.length;
    } while (cursor !== '0');
    return found;
  };

  beforeAll(async () => {
    db = createDb({ url: urls.app, max: 5, applicationName: 'orbit-api-int-stub-port' });
    redis = createApiRedis(config);
    redis.on('error', () => undefined);
    await redis.connect();
    const { identity, cookies, identityHttp } = wireIdentity({
      config,
      log: silentLogger,
      oidc: createFakeOidcPort(),
    });
    // üretim kablolaması (stub port dahil); yalnızca depo test ön ekiyle sarılı
    const authz = wireAuthz({
      config,
      log: silentLogger,
      identity,
      cache: prefixedStore(createRedisCacheStore(redis), prefix),
    });
    app = await buildApp({ logger: false, deps: { db, identity, authz, cookies, identityHttp } });
    await app.ready();

    await identity.tenants.create(db, {
      slug,
      name: 'Stub Port',
      admin: { email: `admin-${slug}@example.test`, name: 'Admin' },
    });
    admin = await login(`admin-${slug}@example.test`);
    const memberEmail = `member-${slug}@example.test`;
    const invited = await as(admin, 'POST', '/members/invite', { email: memberEmail });
    expect(invited.statusCode).toBe(201);
    member = await login(memberEmail);
    const schemes = await as(admin, 'GET', '/permission-schemes');
    defaultSchemeId = schemes.json().find((s: { isDefault: boolean }) => s.isDefault).id as string;
  });

  afterAll(async () => {
    await app.close();
    const found: string[] = [];
    let cursor = '0';
    do {
      const [next, batch] = await redis.scan(cursor, 'MATCH', `${prefix}*`, 'COUNT', 500);
      cursor = next;
      found.push(...batch);
    } while (cursor !== '0');
    if (found.length > 0) await redis.del(...found);
    redis.disconnect();
    await db.close();
  });

  it('100 random project uuids without a scheme assignment: all 200 with identical bodies and no gen/eff key is written', async () => {
    // Arrange
    const before = { gen: await countKeys('gen'), eff: await countKeys('eff') };
    const responses: Array<{ status: number; body: unknown }> = [];

    // Act: 10 × 10 paralel (havuz 5)
    for (let batch = 0; batch < 10; batch += 1) {
      const results = await Promise.all(
        Array.from({ length: 10 }, () => as(member, 'GET', `/projects/${uuidv7()}/permissions/me`)),
      );
      responses.push(...results.map((res) => ({ status: res.statusCode, body: res.json() })));
    }
    const after = { gen: await countKeys('gen'), eff: await countKeys('eff') };

    // Assert
    expect(responses).toEqual(Array.from({ length: 100 }, () => responses[0]));
    expect(responses[0]).toEqual({ status: 200, body: { permissions: [] } });
    expect({ gen: after.gen - before.gen, eff: after.eff - before.eff }).toEqual({
      gen: 0,
      eff: 0,
    });
  });

  it('a project with a scheme assignment is known: the same endpoint fills L2 (positive control)', async () => {
    // Arrange
    const projectId = uuidv7();
    const assigned = await as(admin, 'PUT', `/projects/${projectId}/permission-scheme`, {
      schemeId: defaultSchemeId,
    });
    expect(assigned.statusCode).toBe(200);
    const before = await countKeys('eff');

    // Act
    const res = await as(member, 'GET', `/projects/${projectId}/permissions/me`);

    // Assert
    expect(res.statusCode).toBe(200);
    expect((await countKeys('eff')) - before).toBeGreaterThanOrEqual(1);
  });

  /**
   * A3 · BL-187 (security HIGH): uuid harf varyantları ayrı cache anahtarına düşüyordu — atamalı (bilinen) proje ×
   * 2^harf sayısı kadar `gen:p` (TTL 24 saat) + `eff` anahtarı (BL-93 yüzeyi) ve invalidation'ın atladığı bayat
   * girdiler. Sözleşme: anahtarlar kanonik küçük harf → tüm varyantlar tek `gen:p` + tek `eff` anahtarına düşer.
   */
  it('50 letter-case variants of one assigned project id: all 200 with identical bodies, at most one gen:p and one eff key are written', async () => {
    // Arrange: harf konumları üzerinde bit maskesi → 50 farklı varyant (k = 0 tamamen küçük harf)
    const projectId = '0199abcd-efab-7cde-bfab-cdefabcdefab';
    const letterAt = [...projectId].flatMap((ch, i) => (/[a-f]/.test(ch) ? [i] : []));
    const variant = (k: number) =>
      [...projectId]
        .map((ch, i) => {
          const bit = letterAt.indexOf(i);
          return bit >= 0 && (k >> bit) & 1 ? ch.toUpperCase() : ch;
        })
        .join('');
    const variants = Array.from({ length: 50 }, (_, k) => variant(k));
    expect(new Set(variants).size).toBe(50);
    const assigned = await as(admin, 'PUT', `/projects/${projectId}/permission-scheme`, {
      schemeId: defaultSchemeId,
    });
    expect(assigned.statusCode).toBe(200);
    const before = { genP: await countKeys('gen:p'), eff: await countKeys('eff') };
    const responses: Array<{ status: number; body: unknown }> = [];

    // Act: 5 × 10 paralel (havuz 5)
    for (let batch = 0; batch < 5; batch += 1) {
      const results = await Promise.all(
        variants
          .slice(batch * 10, batch * 10 + 10)
          .map((id) => as(member, 'GET', `/projects/${id}/permissions/me`)),
      );
      responses.push(...results.map((res) => ({ status: res.statusCode, body: res.json() })));
    }
    const after = { genP: await countKeys('gen:p'), eff: await countKeys('eff') };

    // Assert
    expect(responses).toEqual(Array.from({ length: 50 }, () => responses[0]));
    expect(responses[0]?.status).toBe(200);
    expect(after.genP - before.genP).toBeLessThanOrEqual(1);
    expect(after.eff - before.eff).toBeLessThanOrEqual(1);
  });
});
