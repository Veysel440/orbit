import { createMemoryCacheStore } from '@orbit/authz';
import { FixedClock, silentLogger, systemClock, uuidv7 } from '@orbit/core';
import { assertSessionTimeouts, createDb, type DbConnection, drizzleTx } from '@orbit/db';
import { resolveTestDbUrls, resolveTestRedisUrl } from '@orbit/db/testing';
import { createFakeOidcPort } from '@orbit/identity/testing';
import type { FastifyInstance, InjectOptions } from 'fastify';
import type { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildApp } from '../../src/app.js';
import { createApiRedis, wireAuthz } from '../../src/authz.js';
import { loadConfig } from '../../src/config.js';
import { wireIdentity } from '../../src/identity.js';
import { wireRateLimit } from '../../src/rate-limit/wiring.js';
import { API_TEST_DB } from './global-setup.js';

/**
 * Pentest-lite (M7-P4 §6.2 #4/#5, ADR-0005 ek karar): gerçek Postgres + gerçek Redis üzerinde, tam `buildApp`
 * ile HTTP sözleşmesinin güvenlik kenarları — tenant izolasyonu (IDOR → 404), token scope, CSRF, 429 + `Retry-After`,
 * yabancı tenant cursor'ı, `statement_timeout` → 503, Redis kesintisinde fail-closed `auth`, CORS/başlıklar.
 * Üç app aynı DB/identity/authz'ı paylaşır: `app` (limitsiz; senaryoların çoğu), `limited` (gerçek Redis GCRA,
 * `FixedClock`), `outage` (erişilemez Redis + in-memory yedek). Redis istemcisi ve rate limit kablolaması
 * `server.ts` ile aynı yardımcılardan (`createApiRedis`, `wireRateLimit`) — prod kablolaması sürüklenirse test görür.
 */

const ALLOWED_ORIGIN = 'https://app.orbit.test';

type Session = { cookie: string; csrf: { 'x-csrf-token': string } };

describe('pentest-lite: tenant isolation, scopes, CSRF, rate limit, cursor, timeouts (real Postgres + Redis)', () => {
  const urls = resolveTestDbUrls(API_TEST_DB);
  const config = loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: urls.app,
    REDIS_URL: resolveTestRedisUrl(),
    // fail-fast istemci: Docker Redis'te Lua p99 ~3 ms; prod varsayılanı 50 ms yavaş CI'da kırılgan olurdu
    REDIS_COMMAND_TIMEOUT_MS: '500',
    AUTH_SECRET: 'integration-test-secret-integration-test-secret',
    AUTH_DEV_LOGIN: 'true',
    CORS_ORIGINS: ALLOWED_ORIGIN,
    // admin grubu: 6/dk burst 3 → T = 10 s (429 senaryosu; Redis PX = TAT−now ≥ 30 s: gerçek saat FixedClock'tan bağımsız
    // ilerlerken anahtar yüklü CI'da bile silinmez — db-specialist Düşük-4); diğerleri geniş — senaryolar birbirini boğmasın
    RATE_LIMIT_ADMIN: '6:3',
    RATE_LIMIT_AUTH: '600:100',
    RATE_LIMIT_READ: '600:100',
    RATE_LIMIT_WRITE: '600:100',
    RATE_LIMIT_TENANT: '6000:1000',
  });
  const clock = new FixedClock(new Date());
  const keyPrefix = `orbit-test:${uuidv7()}:rl`;
  const slugA = `hda${uuidv7().slice(-8)}`;
  const slugB = `hdb${uuidv7().slice(-8)}`;

  let db: DbConnection;
  let slowDb: DbConnection;
  let redis: Redis;
  let deadRedis: Redis;
  let app: FastifyInstance;
  let limited: FastifyInstance;
  let outage: FastifyInstance;
  let tenantA: string;
  let tenantB: string;
  let adminA: string;
  let adminB: string;
  let a: Session;
  let b: Session;

  const login = async (slug: string, email: string): Promise<Session> => {
    const response = await app.inject({
      method: 'POST',
      url: '/auth/dev/login',
      payload: { tenant: slug, email },
    });
    expect(response.statusCode).toBe(200);
    const cookie = String(response.headers['set-cookie']).split(';')[0]!.slice('orbit_sid='.length);
    return { cookie, csrf: { 'x-csrf-token': response.json().csrfToken as string } };
  };

  /** Çerezli istek; mutasyonda CSRF başlığı çağıranın sorumluluğu (senaryolar başlıksız/yanlış başlıklı da atar). */
  const asUser = (
    target: FastifyInstance,
    session: Session,
    options: InjectOptions & { csrf?: boolean },
  ) => {
    const { csrf, headers, ...rest } = options;
    return target.inject({
      ...rest,
      cookies: { orbit_sid: session.cookie },
      headers: { ...(csrf ? session.csrf : {}), ...(headers as Record<string, string>) },
    });
  };

  const asToken = (target: FastifyInstance, token: string, options: InjectOptions) =>
    target.inject({ ...options, headers: { authorization: `Bearer ${token}` } });

  beforeAll(async () => {
    // api havuzu: server.ts ile aynı zaman aşımları (config varsayılanları 5 s / 10 s)
    db = createDb({
      url: urls.app,
      max: 5,
      applicationName: 'orbit-api-int-hardening',
      statementTimeoutMs: config.DB_STATEMENT_TIMEOUT_MS,
      idleInTransactionTimeoutMs: config.DB_IDLE_IN_TX_TIMEOUT_MS,
    });
    // kısa statement_timeout'lu ikinci havuz: 503 senaryosu saniyeler beklemesin
    slowDb = createDb({
      url: urls.app,
      max: 1,
      applicationName: 'orbit-api-int-slow',
      statementTimeoutMs: 200,
      idleInTransactionTimeoutMs: 10_000,
    });
    const { identity, cookies, identityHttp } = wireIdentity({
      config,
      log: silentLogger,
      oidc: createFakeOidcPort(),
    });
    const authz = wireAuthz({
      config,
      log: silentLogger,
      identity,
      cache: createMemoryCacheStore(systemClock),
    });
    const base = { db, identity, authz, cookies, identityHttp };

    app = await buildApp({
      logger: false,
      deps: { ...base, cors: { origins: config.CORS_ORIGINS } },
    });
    // yalnızca test: tenant tx'i içinde uzun/kısa sorgu (E6 zincirini uçtan uca sürer: 57014 → error-mapper 503)
    app.get('/__test/slow', { config: { auth: 'public', rateLimit: false } }, async () => {
      await slowDb.tenant(tenantA, (tx) => drizzleTx(tx).execute('select pg_sleep(1)'));
      return { ok: true };
    });
    app.get('/__test/fast', { config: { auth: 'public', rateLimit: false } }, async () => {
      await slowDb.tenant(tenantA, (tx) => drizzleTx(tx).execute('select 1'));
      return { ok: true };
    });
    await app.ready();

    // server.ts ile aynı istemci profili (fail-fast) ve kablolama; yalnızca anahtar ön eki test izolasyonu için
    redis = createApiRedis(config);
    redis.on('error', () => undefined);
    await redis.connect();
    limited = await buildApp({
      logger: false,
      clock,
      deps: { ...base, rateLimit: { ...wireRateLimit(config, redis), keyPrefix } },
    });
    await limited.ready();

    deadRedis = createApiRedis({ ...config, REDIS_URL: 'redis://127.0.0.1:1' });
    deadRedis.on('error', () => undefined);
    await deadRedis.connect().catch(() => undefined);
    outage = await buildApp({
      logger: false,
      clock,
      deps: {
        ...base,
        rateLimit: { ...wireRateLimit(config, deadRedis), keyPrefix: `${keyPrefix}:outage` },
      },
    });
    await outage.ready();

    const createdA = await identity.tenants.create(db, {
      slug: slugA,
      name: 'Hardening A',
      admin: { email: `admin-${slugA}@example.test`, name: 'Admin A' },
    });
    const createdB = await identity.tenants.create(db, {
      slug: slugB,
      name: 'Hardening B',
      admin: { email: `admin-${slugB}@example.test`, name: 'Admin B' },
    });
    tenantA = createdA.tenant.id;
    tenantB = createdB.tenant.id;
    adminA = createdA.adminUserId;
    adminB = createdB.adminUserId;
    a = await login(slugA, `admin-${slugA}@example.test`);
    b = await login(slugB, `admin-${slugB}@example.test`);
  });

  afterAll(async () => {
    await Promise.all([app.close(), limited.close(), outage.close()]);
    const found: string[] = [];
    let cursor = '0';
    do {
      const [next, batch] = await redis.scan(cursor, 'MATCH', `${keyPrefix}*`, 'COUNT', 500);
      cursor = next;
      found.push(...batch);
    } while (cursor !== '0');
    if (found.length > 0) await redis.del(...found);
    redis.disconnect();
    deadRedis.disconnect();
    await Promise.all([db.close(), slowDb.close()]);
  });

  it("(IDOR) tenant B's cookie with tenant A's ids → 404 NOT_FOUND (not 403) on read, write and delete; A's data untouched", async () => {
    const created = await asUser(app, a, {
      method: 'POST',
      url: '/groups',
      csrf: true,
      payload: { name: 'a-only' },
    });
    expect(created.statusCode).toBe(201);
    const groupIdA = created.json().id as string;
    const schemes = await asUser(app, a, { method: 'GET', url: '/permission-schemes' });
    const schemeIdA = schemes.json().find((s: { isDefault: boolean }) => s.isDefault).id as string;

    const probes: Array<InjectOptions & { csrf?: boolean }> = [
      { method: 'GET', url: `/groups/${groupIdA}` },
      { method: 'GET', url: `/groups/${groupIdA}/members` },
      { method: 'GET', url: `/members/${adminA}` },
      { method: 'GET', url: `/permission-schemes/${schemeIdA}` },
      { method: 'PATCH', url: `/groups/${groupIdA}`, csrf: true, payload: { name: 'pwned' } },
      {
        method: 'PUT',
        url: `/groups/${groupIdA}/members`,
        csrf: true,
        payload: { userIds: [adminB] },
      },
      { method: 'PATCH', url: `/members/${adminA}`, csrf: true, payload: { isTenantAdmin: false } },
      { method: 'DELETE', url: `/groups/${groupIdA}`, csrf: true },
      { method: 'DELETE', url: `/members/${adminA}`, csrf: true },
    ];
    for (const probe of probes) {
      const response = await asUser(app, b, probe);
      expect(response.statusCode, `${probe.method} ${probe.url}`).toBe(404);
      expect(response.json().error).toMatchObject({
        code: 'NOT_FOUND',
        requestId: expect.any(String),
      });
      expect(response.body).not.toContain(tenantA);
    }

    // A tarafında hiçbir şey değişmedi
    const still = await asUser(app, a, { method: 'GET', url: `/groups/${groupIdA}` });
    expect(still.statusCode).toBe(200);
    expect(still.json()).toMatchObject({ id: groupIdA, name: 'a-only' });
    const me = await asUser(app, a, { method: 'GET', url: '/me' });
    expect(me.json().membership).toMatchObject({ status: 'active', isTenantAdmin: true });
  });

  it('(scope) read token: write → 403 TOKEN_SCOPE, admin endpoints → 403 TENANT_ADMIN_REQUIRED, minting → 403 SESSION_REQUIRED; write token mutates without CSRF but is not admin', async () => {
    const mint = async (scopes: string[]) => {
      const response = await asUser(app, a, {
        method: 'POST',
        url: '/me/api-tokens',
        csrf: true,
        payload: { name: `pt-${scopes.join('-')}`, scopes },
      });
      expect(response.statusCode).toBe(201);
      return response.json().token as string;
    };
    const readToken = await mint(['read']);
    const writeToken = await mint(['write']);

    const reason = async (response: {
      statusCode: number;
      json: () => { error: { details: unknown } };
    }) => {
      expect(response.statusCode).toBe(403);
      return (response.json().error.details as { reason: string }).reason;
    };

    expect((await asToken(app, readToken, { method: 'GET', url: '/groups' })).statusCode).toBe(200);
    // BL-69 (K-06): PATCH /me yalnızca oturum — scope denetiminden önce SESSION_REQUIRED (eski: TOKEN_SCOPE)
    expect(
      await reason(
        await asToken(app, readToken, { method: 'PATCH', url: '/me', payload: { name: 'Nope' } }),
      ),
    ).toBe('SESSION_REQUIRED');
    expect(
      await reason(
        await asToken(app, readToken, { method: 'POST', url: '/groups', payload: { name: 'x' } }),
      ),
    ).toBe('TENANT_ADMIN_REQUIRED');
    expect(
      await reason(
        await asToken(app, readToken, {
          method: 'POST',
          url: '/members/invite',
          payload: { email: `nope-${slugA}@example.test` },
        }),
      ),
    ).toBe('TENANT_ADMIN_REQUIRED');
    expect(
      await reason(
        await asToken(app, readToken, {
          method: 'POST',
          url: '/me/api-tokens',
          payload: { name: 'escalate', scopes: ['admin'] },
        }),
      ),
    ).toBe('SESSION_REQUIRED');

    // iptal mutasyondur: sızan `read` token sahibinin diğer token'larını iptal edemez (security-auditor Adım 4 LOW)
    const tokens = await asToken(app, readToken, { method: 'GET', url: '/me/api-tokens' });
    expect(tokens.statusCode).toBe(200);
    const writeTokenId = tokens.json().find((t: { name: string }) => t.name === 'pt-write')
      .id as string;
    expect(
      await reason(
        await asToken(app, readToken, { method: 'DELETE', url: `/me/api-tokens/${writeTokenId}` }),
      ),
    ).toBe('TOKEN_SCOPE');

    // write scope: profil düzenleme yalnızca oturum (BL-69 / K-06) → write token bile 403 SESSION_REQUIRED
    // (eski: 200). Bearer mutasyonun CSRF muafiyeti (E2) token uçlarında sürer: write token read token'ı başlıksız
    // iptal eder (204). Admin uçları yine kapalı (scope admin'i daraltır).
    expect(
      await reason(
        await asToken(app, writeToken, {
          method: 'PATCH',
          url: '/me',
          payload: { name: 'Admin A' },
        }),
      ),
    ).toBe('SESSION_REQUIRED');
    const readTokenId = tokens.json().find((t: { name: string }) => t.name === 'pt-read')
      .id as string;
    const revokedWithoutCsrf = await asToken(app, writeToken, {
      method: 'DELETE',
      url: `/me/api-tokens/${readTokenId}`,
    });
    expect(revokedWithoutCsrf.statusCode).toBe(204);
    expect(
      await reason(
        await asToken(app, writeToken, { method: 'POST', url: '/groups', payload: { name: 'x' } }),
      ),
    ).toBe('TENANT_ADMIN_REQUIRED');
    // scope enum dışı değer → 422 (şema); scope yükseltme yolu yok
    const bogus = await asUser(app, a, {
      method: 'POST',
      url: '/me/api-tokens',
      csrf: true,
      payload: { name: 'bogus', scopes: ['superuser'] },
    });
    expect(bogus.statusCode).toBe(422);
  });

  it('(session-only) PATCH /me and GET /me/sessions reject Bearer tokens of every scope with 403 SESSION_REQUIRED; the cookie session still reads its sessions (200)', async () => {
    // Arrange — BL-69 (K-06): sızan token oturum listesini (IP, UA) okuyamaz, profili değiştiremez
    const tokenOf = async (scope: 'read' | 'write' | 'admin') => {
      const response = await asUser(app, a, {
        method: 'POST',
        url: '/me/api-tokens',
        csrf: true,
        payload: { name: `so-${scope}`, scopes: [scope] },
      });
      expect(response.statusCode).toBe(201);
      return response.json().token as string;
    };
    const tokens = {
      read: await tokenOf('read'),
      write: await tokenOf('write'),
      admin: await tokenOf('admin'),
    };

    // Act
    const reasons: Record<string, unknown> = {};
    for (const [scope, token] of Object.entries(tokens)) {
      for (const probe of [
        { method: 'GET' as const, url: '/me/sessions' },
        { method: 'PATCH' as const, url: '/me', payload: { name: 'Admin A' } },
      ]) {
        const response = await asToken(app, token, probe);
        reasons[`${scope} ${probe.method} ${probe.url}`] = {
          status: response.statusCode,
          reason: response.json().error?.details?.reason,
        };
      }
    }
    const viaCookie = await asUser(app, a, { method: 'GET', url: '/me/sessions' });

    // Assert
    const denied = { status: 403, reason: 'SESSION_REQUIRED' };
    expect(reasons).toEqual({
      'read GET /me/sessions': denied,
      'read PATCH /me': denied,
      'write GET /me/sessions': denied,
      'write PATCH /me': denied,
      'admin GET /me/sessions': denied,
      'admin PATCH /me': denied,
    });
    expect(viaCookie.statusCode).toBe(200);
  });

  it("(CSRF) cookie mutation: no header → 403 CSRF_TOKEN_MISSING; another session's token or garbage → 403 CSRF_TOKEN_INVALID; own token → 201; GET needs no header", async () => {
    const missing = await asUser(app, a, {
      method: 'POST',
      url: '/groups',
      payload: { name: 'csrf' },
    });
    expect(missing.statusCode).toBe(403);
    expect(missing.json().error.details).toEqual({ reason: 'CSRF_TOKEN_MISSING' });

    const foreign = await asUser(app, a, {
      method: 'POST',
      url: '/groups',
      headers: b.csrf, // başka oturumun (tenant B admin'i) token'ı — HMAC(sessionId) uyuşmaz
      payload: { name: 'csrf' },
    });
    expect(foreign.statusCode).toBe(403);
    expect(foreign.json().error.details).toEqual({ reason: 'CSRF_TOKEN_INVALID' });

    const garbage = await asUser(app, a, {
      method: 'POST',
      url: '/groups',
      headers: { 'x-csrf-token': 'A'.repeat(43) },
      payload: { name: 'csrf' },
    });
    expect(garbage.statusCode).toBe(403);
    expect(garbage.json().error.details).toEqual({ reason: 'CSRF_TOKEN_INVALID' });

    const ok = await asUser(app, a, {
      method: 'POST',
      url: '/groups',
      csrf: true,
      payload: { name: 'csrf' },
    });
    expect(ok.statusCode).toBe(201);
    expect((await asUser(app, a, { method: 'GET', url: '/groups' })).statusCode).toBe(200);
    // /me token'ı dev-login'dekiyle aynı oturuma bağlı → aynı değer
    const me = await asUser(app, a, { method: 'GET', url: '/me' });
    expect(me.json().csrfToken).toBe(a.csrf['x-csrf-token']);
  });

  it('(429) admin burst on real Redis: 3 pass with RateLimit-*, 4th → 429 RATE_LIMITED + Retry-After; passes again exactly after retryAfterMs; read group unaffected', async () => {
    const create = (name: string) =>
      asUser(limited, a, { method: 'POST', url: '/groups', csrf: true, payload: { name } });

    const passes = [await create('rl-1'), await create('rl-2'), await create('rl-3')];
    expect(passes.map((r) => r.statusCode)).toEqual([201, 201, 201]);
    expect(passes.map((r) => r.headers['ratelimit-remaining'])).toEqual(['2', '1', '0']);
    expect(passes[0]!.headers['ratelimit-policy']).toBe('6;w=60;burst=3');

    const rejected = await create('rl-4');
    expect(rejected.statusCode).toBe(429);
    expect(rejected.json()).toEqual({
      error: {
        code: 'RATE_LIMITED',
        message: 'Too many requests',
        details: { group: 'admin', scope: 'actor', retryAfterMs: 10_000 },
        requestId: rejected.headers['x-request-id'],
      },
    });
    expect(rejected.headers['retry-after']).toBe('10');
    expect(rejected.headers['ratelimit-remaining']).toBe('0');
    // red kovayı tüketmedi ve grup 'rl-4' yazılmadı
    const list = await asUser(limited, a, { method: 'GET', url: '/groups?limit=200' });
    expect(list.statusCode).toBe(200); // read grubu ayrı kova
    expect(list.json().items.map((g: { name: string }) => g.name)).not.toContain('rl-4');

    // Retry-After doğru: 1 ms erken hâlâ 429, tam süre dolunca 201 (zaman API'den gelir — GCRA `now`)
    clock.advance(9999);
    const early = await create('rl-4');
    expect(early.statusCode).toBe(429);
    expect(early.json().error.details.retryAfterMs).toBe(1);
    clock.advance(1);
    const late = await create('rl-4');
    expect(late.statusCode).toBe(201);
    expect(late.headers['ratelimit-remaining']).toBe('0');
    // Redis'te aktör anahtarı test ön ekiyle (tenant `_all` anahtarının TTL'i geniş politikada ms mertebesinde — burada sınanmaz)
    const keys = await redis.keys(`${keyPrefix}:${tenantA}:*`);
    expect(keys).toContain(`${keyPrefix}:${tenantA}:${adminA}:admin`);
  });

  it('(outage) Redis unreachable: read falls back in-memory (200), public dev-login is fail-closed 429 LIMITER_UNAVAILABLE + Retry-After 5', async () => {
    const read = await asUser(outage, a, { method: 'GET', url: '/groups' });
    expect(read.statusCode).toBe(200);
    expect(read.headers['ratelimit-limit']).toBe('300'); // yedek politika ×0.5

    const loginAttempt = await outage.inject({
      method: 'POST',
      url: '/auth/dev/login',
      payload: { tenant: slugA, email: `admin-${slugA}@example.test` },
    });
    expect(loginAttempt.statusCode).toBe(429);
    expect(loginAttempt.json().error.details).toEqual({
      group: 'auth',
      scope: 'ip',
      reason: 'LIMITER_UNAVAILABLE',
      retryAfterMs: 5000,
    });
    expect(loginAttempt.headers['retry-after']).toBe('5');
    expect(String(loginAttempt.headers['set-cookie'] ?? '')).toBe(''); // oturum açılmadı
  });

  it("(cursor) tenant B's signed cursor is rejected in tenant A: 422 CURSOR_INVALID / TENANT_MISMATCH; still valid in B", async () => {
    for (const name of ['b-1', 'b-2']) {
      const created = await asUser(app, b, {
        method: 'POST',
        url: '/groups',
        csrf: true,
        payload: { name },
      });
      expect(created.statusCode).toBe(201);
    }
    const firstPage = await asUser(app, b, { method: 'GET', url: '/groups?limit=1' });
    expect(firstPage.statusCode).toBe(200);
    const cursor = firstPage.json().nextCursor as string;
    expect(cursor).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/);

    const inA = await asUser(app, a, {
      method: 'GET',
      url: `/groups?limit=1&cursor=${encodeURIComponent(cursor)}`,
    });
    expect(inA.statusCode).toBe(422);
    expect(inA.json().error.details).toMatchObject({
      reason: 'CURSOR_INVALID',
      code: 'TENANT_MISMATCH',
    });
    expect(inA.body).not.toContain(tenantB);

    const inB = await asUser(app, b, {
      method: 'GET',
      url: `/groups?limit=1&cursor=${encodeURIComponent(cursor)}`,
    });
    expect(inB.statusCode).toBe(200);
    expect(inB.json().items).toHaveLength(1);
  });

  it('(E6) api pool carries statement_timeout/idle timeouts; a statement over the limit → 503 UNAVAILABLE TIMEOUT + Retry-After 1 without SQL text; pool recovers', async () => {
    await expect(
      assertSessionTimeouts(db.sql, {
        statementTimeoutMs: config.DB_STATEMENT_TIMEOUT_MS,
        idleInTransactionTimeoutMs: config.DB_IDLE_IN_TX_TIMEOUT_MS,
      }),
    ).resolves.toBeUndefined();
    expect(config.DB_STATEMENT_TIMEOUT_MS).toBe(5000);
    expect(config.DB_IDLE_IN_TX_TIMEOUT_MS).toBe(10_000);

    const slow = await app.inject({ method: 'GET', url: '/__test/slow' });
    expect(slow.statusCode).toBe(503);
    expect(slow.headers['retry-after']).toBe('1');
    expect(slow.json()).toEqual({
      error: {
        code: 'UNAVAILABLE',
        message: expect.any(String),
        details: { reason: 'TIMEOUT' },
        requestId: slow.headers['x-request-id'],
      },
    });
    expect(slow.body).not.toMatch(/pg_sleep|statement timeout|57014/);

    const fast = await app.inject({ method: 'GET', url: '/__test/fast' });
    expect(fast.statusCode).toBe(200);
  });

  it('(E2/E3) allowlisted origin gets exact ACAO + credentials + Vary; foreign origin gets no CORS headers; helmet set on every response', async () => {
    const allowed = await asUser(app, a, {
      method: 'GET',
      url: '/me',
      headers: { origin: ALLOWED_ORIGIN },
    });
    expect(allowed.statusCode).toBe(200);
    expect(allowed.headers['access-control-allow-origin']).toBe(ALLOWED_ORIGIN);
    expect(allowed.headers['access-control-allow-credentials']).toBe('true');
    expect(String(allowed.headers['vary'])).toMatch(/Origin/);

    const foreign = await asUser(app, a, {
      method: 'GET',
      url: '/me',
      headers: { origin: 'https://evil.test' },
    });
    expect(foreign.statusCode).toBe(200); // istek işlenir, tarayıcı yanıtı okuyamaz
    expect(foreign.headers['access-control-allow-origin']).toBeUndefined();
    expect(foreign.headers['access-control-allow-credentials']).toBeUndefined();

    for (const response of [allowed, foreign, await app.inject({ method: 'GET', url: '/nope' })]) {
      expect(response.headers['content-security-policy']).toBe(
        "default-src 'none';frame-ancestors 'none'",
      );
      expect(response.headers['x-content-type-options']).toBe('nosniff');
      expect(response.headers['x-frame-options']).toBe('DENY');
      expect(response.headers['referrer-policy']).toBe('no-referrer');
      expect(response.headers['strict-transport-security']).toBeUndefined(); // TLS değil (secure=false)
      expect(response.headers['x-powered-by']).toBeUndefined();
    }
  });
});
