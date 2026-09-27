import { uuidv7 } from '@orbit/core';
import type { FastifyContextConfig, FastifyRequest } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { resolveGroup } from '../../src/plugins/rate-limit.js';
import type { RateLimitKey, RateLimiter } from '../../src/rate-limit/limiter.js';
import { createMemoryRateLimiter } from '../../src/rate-limit/memory-rate-limiter.js';
import type { RateLimitPolicy } from '../../src/rate-limit/policy.js';
import { createFixture, type Fixture } from './fixture.js';

const RATE_HEADERS = [
  'ratelimit-limit',
  'ratelimit-remaining',
  'ratelimit-reset',
  'ratelimit-policy',
];

/** Küçük burst'ler: auth/write T = 1000 ms · read T = 100 ms · admin T = 1000 ms · tenant pratikte sınırsız. */
const SMALL: Partial<RateLimitPolicy> = {
  auth: { perMinute: 60, burst: 3 },
  read: { perMinute: 600, burst: 3 },
  write: { perMinute: 60, burst: 3 },
  admin: { perMinute: 60, burst: 2 },
  tenant: { perMinute: 6000, burst: 1000 },
};

function fakeRequest(input: {
  method: string;
  url?: string;
  config?: FastifyContextConfig;
}): FastifyRequest {
  return {
    method: input.method,
    routeOptions: { url: input.url, config: input.config ?? {} },
  } as unknown as FastifyRequest;
}

/** Limiter'a giden anahtarları kaydeder (anahtar şeması ADR-0006 §2). */
function recording(inner: RateLimiter): RateLimiter & { calls: RateLimitKey[][] } {
  const calls: RateLimitKey[][] = [];
  return {
    calls,
    check(keys, nowMs) {
      calls.push([...keys]);
      return inner.check(keys, nowMs);
    },
  };
}

const failing: RateLimiter = {
  check: () => Promise.reject(new Error('ECONNREFUSED 127.0.0.1:6379')),
};

const rateHeaders = (headers: Record<string, unknown>) =>
  Object.fromEntries(RATE_HEADERS.map((h) => [h, headers[h]]));

const noRateHeaders = (headers: Record<string, unknown>) =>
  RATE_HEADERS.every((h) => headers[h] === undefined);

describe('resolveGroup (ADR-0006 §3)', () => {
  it.each([
    ['auth', 'GET'],
    ['admin', 'POST'],
    ['read', 'POST'],
    ['write', 'GET'],
  ] as const)('an explicit route tag %s wins over the method (%s)', (tag, method) => {
    expect(resolveGroup(fakeRequest({ method, url: '/x', config: { rateLimit: tag } }))).toBe(tag);
  });

  it.each([
    ['POST', '/auth/dev/login'],
    ['GET', '/auth/oidc/start'],
    ['GET', '/auth/oidc/callback'],
  ])('a public %s %s route is the auth group', (method, url) => {
    expect(resolveGroup(fakeRequest({ method, url, config: { auth: 'public' } }))).toBe('auth');
  });

  it('an authenticated (non-public) /auth/* route is not the auth group — POST /auth/logout is write', () => {
    expect(
      resolveGroup(
        fakeRequest({ method: 'POST', url: '/auth/logout', config: { auth: 'authenticated' } }),
      ),
    ).toBe('write');
  });

  it('a public route outside /auth/ falls back to the method rule', () => {
    expect(
      resolveGroup(fakeRequest({ method: 'GET', url: '/ping', config: { auth: 'public' } })),
    ).toBe('read');
  });

  it('`rateLimit: false` (health) resolves to null — unlimited, no method fallback', () => {
    expect(
      resolveGroup(
        fakeRequest({
          method: 'GET',
          url: '/health',
          config: { auth: 'public', rateLimit: false },
        }),
      ),
    ).toBeNull();
  });

  it.each([
    ['GET', 'read'],
    ['HEAD', 'read'],
    ['POST', 'write'],
    ['PUT', 'write'],
    ['PATCH', 'write'],
    ['DELETE', 'write'],
  ] as const)('untagged member route: %s → %s', (method, group) => {
    expect(resolveGroup(fakeRequest({ method, url: '/groups' }))).toBe(group);
  });
});

describe('rate-limit plugin: groups, keys, headers, 429 contract', () => {
  let f: Fixture;
  let limiter: ReturnType<typeof recording>;
  beforeAll(async () => {
    limiter = recording(createMemoryRateLimiter());
    f = await createFixture({
      devLogin: true,
      rateLimit: { policy: SMALL, limiter, keyPrefix: 'test:rl' },
    });
  });
  afterAll(() => f.app.close());

  it('public dev-login is the auth group on the IP key: 3 pass with RateLimit-* headers, the 4th is 429 scope ip', async () => {
    // Arrange
    f.addUser({ email: 'ip-login@acme.test' });
    const login = () =>
      f.app.inject({
        method: 'POST',
        url: '/auth/dev/login',
        remoteAddress: '10.0.0.11',
        payload: { tenant: 'acme', email: 'ip-login@acme.test' },
      });

    // Act
    const first = await login();
    await login();
    const third = await login();
    const fourth = await login();

    // Assert — izinli yanıt başlıkları (T = 1000 ms → reset 1 s)
    expect(first.statusCode).toBe(200);
    expect(rateHeaders(first.headers)).toEqual({
      'ratelimit-limit': '60',
      'ratelimit-remaining': '2',
      'ratelimit-reset': '1',
      'ratelimit-policy': '60;w=60;burst=3',
    });
    expect(third.statusCode).toBe(200);
    expect(third.headers['ratelimit-remaining']).toBe('0');
    // 4. istek: 429 sözleşmesi
    expect(fourth.statusCode).toBe(429);
    expect(fourth.json()).toEqual({
      error: {
        code: 'RATE_LIMITED',
        message: 'Too many requests',
        details: { group: 'auth', scope: 'ip', retryAfterMs: 1000 },
        requestId: fourth.headers['x-request-id'],
      },
    });
    expect(fourth.headers['retry-after']).toBe('1');
    expect(rateHeaders(fourth.headers)).toEqual({
      'ratelimit-limit': '60',
      'ratelimit-remaining': '0',
      'ratelimit-reset': '3',
      'ratelimit-policy': '60;w=60;burst=3',
    });
    expect(limiter.calls.at(-1)).toEqual([
      { key: 'test:rl:ip:10.0.0.11:auth', policy: { rate: 60, periodMs: 60_000, burst: 3 } },
    ]);
  });

  it('GET /groups is the read group on [actor, tenant] keys (tenant first segment); the 4th request is 429 scope actor', async () => {
    // Arrange
    const bob = f.addUser({ email: 'bob-read@acme.test' });
    const cookie = await f.cookieFor(bob);
    const get = () =>
      f.app.inject({ method: 'GET', url: '/groups', cookies: { orbit_sid: cookie } });

    // Act
    const responses = [await get(), await get(), await get(), await get()];

    // Assert
    expect(responses.map((r) => r.statusCode)).toEqual([200, 200, 200, 429]);
    expect(responses.map((r) => r.headers['ratelimit-remaining'])).toEqual(['2', '1', '0', '0']);
    expect(rateHeaders(responses[0]!.headers)).toEqual({
      'ratelimit-limit': '600',
      'ratelimit-remaining': '2',
      'ratelimit-reset': '1', // resetMs 100 → ceil → 1 s
      'ratelimit-policy': '600;w=60;burst=3',
    });
    expect(responses[3]!.json().error.details).toEqual({
      group: 'read',
      scope: 'actor',
      retryAfterMs: 100,
    });
    expect(responses[3]!.headers['retry-after']).toBe('1'); // ceil(100 / 1000), en az 1
    expect(limiter.calls.at(-1)).toEqual([
      {
        key: `test:rl:${f.tenantId}:${bob}:read`,
        policy: { rate: 600, periodMs: 60_000, burst: 3 },
      },
      {
        key: `test:rl:${f.tenantId}:_all`,
        policy: { rate: 6000, periodMs: 60_000, burst: 1000 },
      },
    ]);
  });

  it('POST /groups carries the admin tag: burst 2, the 3rd request is 429 group admin', async () => {
    const alice = f.addUser({ email: 'alice-admin@acme.test', isTenantAdmin: true });
    const cookie = await f.cookieFor(alice);
    const post = (name: string) =>
      f.app.inject({
        method: 'POST',
        url: '/groups',
        cookies: { orbit_sid: cookie },
        headers: f.csrfFor(cookie),
        payload: { name },
      });

    const responses = [await post('g-admin-1'), await post('g-admin-2'), await post('g-admin-3')];

    expect(responses.map((r) => r.statusCode)).toEqual([201, 201, 429]);
    expect(responses[0]!.headers['ratelimit-policy']).toBe('60;w=60;burst=2');
    expect(responses[2]!.json().error.details).toEqual({
      group: 'admin',
      scope: 'actor',
      retryAfterMs: 1000,
    });
  });

  it('PATCH /me is untagged → write group (burst 3, the 4th is 429 group write)', async () => {
    const carol = f.addUser({ email: 'carol-write@acme.test' });
    const cookie = await f.cookieFor(carol);
    const patch = () =>
      f.app.inject({
        method: 'PATCH',
        url: '/me',
        cookies: { orbit_sid: cookie },
        headers: f.csrfFor(cookie),
        payload: { name: 'Carol' },
      });

    const responses = [await patch(), await patch(), await patch(), await patch()];

    expect(responses.map((r) => r.statusCode)).toEqual([200, 200, 200, 429]);
    expect(responses[0]!.headers['ratelimit-policy']).toBe('60;w=60;burst=3');
    expect(responses[3]!.json().error.details).toEqual({
      group: 'write',
      scope: 'actor',
      retryAfterMs: 1000,
    });
  });

  it('POST /me/api-tokens carries the auth tag on the actor key (not IP): the 4th mint is 429 group auth scope actor', async () => {
    const dave = f.addUser({ email: 'dave-mint@acme.test' });
    const cookie = await f.cookieFor(dave);
    const mint = () =>
      f.app.inject({
        method: 'POST',
        url: '/me/api-tokens',
        cookies: { orbit_sid: cookie },
        headers: f.csrfFor(cookie),
        remoteAddress: '10.0.0.44',
        payload: { name: 'ci', scopes: ['read'] },
      });

    const responses = [await mint(), await mint(), await mint(), await mint()];

    expect(responses.map((r) => r.statusCode)).toEqual([201, 201, 201, 429]);
    expect(responses[3]!.json().error.details).toEqual({
      group: 'auth',
      scope: 'actor',
      retryAfterMs: 1000,
    });
    expect(limiter.calls.at(-1)![0]!.key).toBe(`test:rl:${f.tenantId}:${dave}:auth`);
  });

  it('HEAD shares the read bucket with GET', async () => {
    const erin = f.addUser({ email: 'erin-head@acme.test' });
    const cookie = await f.cookieFor(erin);
    const send = (method: 'GET' | 'HEAD') =>
      f.app.inject({ method, url: '/groups', cookies: { orbit_sid: cookie } });

    const responses = [
      await send('HEAD'),
      await send('HEAD'),
      await send('GET'),
      await send('GET'),
    ];

    expect(responses.map((r) => r.statusCode)).toEqual([200, 200, 200, 429]);
    expect(responses[3]!.json().error.details.group).toBe('read');
  });

  it('after a 429 the bucket refills exactly at now + retryAfterMs (FixedClock): 1 ms early still 429, on time 200', async () => {
    // Arrange — read: T = 100 ms
    const fay = f.addUser({ email: 'fay-time@acme.test' });
    const cookie = await f.cookieFor(fay);
    const get = () =>
      f.app.inject({ method: 'GET', url: '/groups', cookies: { orbit_sid: cookie } });
    await get();
    await get();
    await get();
    const rejected = await get();
    expect(rejected.statusCode).toBe(429);
    expect(rejected.json().error.details.retryAfterMs).toBe(100);

    // Act / Assert — 99 ms sonra hâlâ red (retryAfterMs 1), 100 ms'de izin
    f.clock.advance(99);
    const early = await get();
    expect(early.statusCode).toBe(429);
    expect(early.json().error.details.retryAfterMs).toBe(1);
    expect(early.headers['retry-after']).toBe('1');
    f.clock.advance(1);
    const onTime = await get();
    expect(onTime.statusCode).toBe(200);
    expect(onTime.headers['ratelimit-remaining']).toBe('0');
    expect((await get()).statusCode).toBe(429);
    // 3T sonra kova tamamen boş: remaining yeniden burst − 1
    f.clock.advance(300);
    const refilled = await get();
    expect(refilled.statusCode).toBe(200);
    expect(refilled.headers['ratelimit-remaining']).toBe('2');
  });

  it('/health is tagged rateLimit:false → never limited, no RateLimit-* headers', async () => {
    for (let i = 0; i < 10; i += 1) {
      const res = await f.app.inject({ method: 'GET', url: '/health', remoteAddress: '10.0.0.99' });
      expect(res.statusCode).toBe(200);
      expect(noRateHeaders(res.headers)).toBe(true);
    }
  });

  it('an unknown route answers 404 without touching the limiter (no headers)', async () => {
    const before = limiter.calls.length;
    const res = await f.app.inject({ method: 'GET', url: '/nope', remoteAddress: '10.0.0.98' });
    expect(res.statusCode).toBe(404);
    expect(noRateHeaders(res.headers)).toBe(true);
    expect(limiter.calls.length).toBe(before);
  });

  it('a request without credentials is rejected 401 by authenticate before the limiter runs (ADR-0006 §5)', async () => {
    const before = limiter.calls.length;
    const res = await f.app.inject({ method: 'GET', url: '/groups', remoteAddress: '10.0.0.97' });
    expect(res.statusCode).toBe(401);
    expect(noRateHeaders(res.headers)).toBe(true);
    expect(limiter.calls.length).toBe(before);
  });

  it('a suspended member is counted (limiter runs before tenantContext): 403 with headers, then 429', async () => {
    const gil = f.addUser({ email: 'gil-susp@acme.test', status: 'suspended' });
    const cookie = await f.cookieFor(gil);
    const get = () =>
      f.app.inject({ method: 'GET', url: '/groups', cookies: { orbit_sid: cookie } });

    const responses = [await get(), await get(), await get(), await get()];

    expect(responses.map((r) => r.statusCode)).toEqual([403, 403, 403, 429]);
    expect(responses[0]!.json().error.details).toEqual({ reason: 'MEMBERSHIP_SUSPENDED' });
    expect(responses[0]!.headers['ratelimit-remaining']).toBe('2');
    expect(responses[3]!.json().error.code).toBe('RATE_LIMITED');
  });
});

describe('route tags (ADR-0006 §3.5) — the RateLimit-Policy header reveals the group of every route', () => {
  // Her grup farklı dk değeri taşır → `ratelimit-policy` başlığı grubu kara-kutu olarak açığa çıkarır.
  const POLICY = {
    auth: '61;w=60;burst=50',
    read: '62;w=60;burst=50',
    write: '63;w=60;burst=50',
    admin: '64;w=60;burst=50',
  } as const;
  const ID = '019957d0-0000-7000-8000-000000000001';
  let f: Fixture;
  let limiter: ReturnType<typeof recording>;
  beforeAll(async () => {
    limiter = recording(createMemoryRateLimiter());
    f = await createFixture({
      devLogin: true,
      rateLimit: {
        limiter,
        policy: {
          auth: { perMinute: 61, burst: 50 },
          read: { perMinute: 62, burst: 50 },
          write: { perMinute: 63, burst: 50 },
          admin: { perMinute: 64, burst: 50 },
          tenant: { perMinute: 6000, burst: 1000 },
        },
      },
    });
    f.addUser({ email: 'tags-public@acme.test' });
  });
  afterAll(() => f.app.close());

  it.each([
    // identity — public auth (IP)
    ['POST', '/auth/dev/login', 'auth'],
    ['GET', '/auth/oidc/start?tenant=acme', 'auth'],
    ['GET', '/auth/oidc/callback?code=x&state=y', 'auth'],
    // identity — authenticated / me
    ['POST', '/auth/logout', 'write'],
    ['GET', '/me', 'read'],
    ['PATCH', '/me', 'write'],
    ['GET', '/me/sessions', 'read'],
    ['DELETE', '/me/sessions', 'write'],
    ['DELETE', `/me/sessions/${ID}`, 'write'],
    ['GET', '/me/api-tokens', 'read'],
    ['POST', '/me/api-tokens', 'auth'],
    ['DELETE', `/me/api-tokens/${ID}`, 'write'],
    // identity — tenant admin
    ['GET', '/tenant', 'read'],
    ['PATCH', '/tenant', 'admin'],
    ['GET', '/members', 'read'],
    ['POST', '/members/invite', 'admin'],
    ['GET', `/members/${ID}`, 'read'],
    ['PATCH', `/members/${ID}`, 'admin'],
    ['DELETE', `/members/${ID}`, 'admin'],
    ['GET', '/groups', 'read'],
    ['POST', '/groups', 'admin'],
    ['GET', `/groups/${ID}`, 'read'],
    ['PATCH', `/groups/${ID}`, 'admin'],
    ['DELETE', `/groups/${ID}`, 'admin'],
    ['GET', `/groups/${ID}/members`, 'read'],
    ['PUT', `/groups/${ID}/members`, 'admin'],
    ['POST', `/groups/${ID}/members`, 'admin'],
    ['DELETE', `/groups/${ID}/members/${ID}`, 'admin'],
    ['GET', '/service-accounts', 'read'],
    ['POST', '/service-accounts', 'admin'],
    ['DELETE', `/service-accounts/${ID}`, 'admin'],
    ['GET', `/service-accounts/${ID}/api-tokens`, 'read'],
    ['POST', `/service-accounts/${ID}/api-tokens`, 'auth'],
    ['DELETE', `/service-accounts/${ID}/api-tokens/${ID}`, 'admin'],
    // authz
    ['GET', '/permissions', 'read'],
    ['GET', '/project-roles', 'read'],
    ['POST', '/project-roles', 'admin'],
    ['PATCH', `/project-roles/${ID}`, 'admin'],
    ['DELETE', `/project-roles/${ID}`, 'admin'],
    ['GET', '/permission-schemes', 'read'],
    ['POST', '/permission-schemes', 'admin'],
    ['PUT', '/permission-schemes/default', 'admin'],
    ['GET', `/permission-schemes/${ID}`, 'read'],
    ['PATCH', `/permission-schemes/${ID}`, 'admin'],
    ['DELETE', `/permission-schemes/${ID}`, 'admin'],
    ['POST', `/permission-schemes/${ID}/grants`, 'admin'],
    ['PUT', `/permission-schemes/${ID}/grants`, 'admin'],
    ['DELETE', `/permission-schemes/${ID}/grants/${ID}`, 'admin'],
    ['GET', `/projects/${ID}/permission-scheme`, 'read'],
    ['PUT', `/projects/${ID}/permission-scheme`, 'admin'],
    ['GET', `/projects/${ID}/roles`, 'read'],
    ['PUT', `/projects/${ID}/roles/${ID}/actors`, 'admin'],
    ['GET', `/projects/${ID}/permissions/me`, 'read'],
    ['GET', '/me/browsable-projects', 'read'],
  ] as const)('%s %s → %s', async (method, url, group) => {
    // Arrange — her satır kendi oturumu (logout diğerlerini etkilemesin); gövde/param geçersiz olabilir,
    // rate limit onRequest'te koşar ve başlık 4xx'te de kalır.
    const isPublic = url.startsWith('/auth/oidc') || url.startsWith('/auth/dev');
    const cookie = isPublic
      ? undefined
      : await f.cookieFor(
          f.addUser({ email: `tag-${method}-${url}@acme.test`, isTenantAdmin: true }),
        );

    // Act
    const res = await f.app.inject({
      method,
      url,
      remoteAddress: '10.0.0.77',
      ...(cookie ? { cookies: { orbit_sid: cookie }, headers: f.csrfFor(cookie) } : {}),
      ...(method === 'GET' || method === 'DELETE'
        ? {}
        : {
            payload:
              url === '/auth/dev/login' ? { tenant: 'acme', email: 'tags-public@acme.test' } : {},
          }),
    });

    // Assert — bilinmeyen route'ta (404 handler) başlık hiç olmaz → yanlış tablo satırı da yakalanır
    expect(res.headers['ratelimit-policy'], `${method} ${url} → ${res.statusCode}`).toBe(
      POLICY[group],
    );
  });

  it('the default key prefix is orbit:rl (actor key = prefix:tenant:user:group, tenant key = prefix:tenant:_all)', async () => {
    const zed = f.addUser({ email: 'zed-prefix@acme.test' });
    await f.app.inject({
      method: 'GET',
      url: '/groups',
      cookies: { orbit_sid: await f.cookieFor(zed) },
    });

    expect(limiter.calls.at(-1)!.map((k) => k.key)).toEqual([
      `orbit:rl:${f.tenantId}:${zed}:read`,
      `orbit:rl:${f.tenantId}:_all`,
    ]);
  });
});

describe('rate-limit plugin: tenant total (second key)', () => {
  let f: Fixture;
  beforeAll(async () => {
    f = await createFixture({
      rateLimit: {
        policy: { read: { perMinute: 600, burst: 100 }, tenant: { perMinute: 60, burst: 3 } },
      },
    });
  });
  afterAll(() => f.app.close());

  it('two users of one tenant share the tenant bucket: the 4th request is 429 scope tenant with the tenant limit in headers', async () => {
    // Arrange
    const a = await f.cookieFor(f.addUser({ email: 'a@acme.test' }));
    const b = await f.cookieFor(f.addUser({ email: 'b@acme.test' }));
    const get = (cookie: string) =>
      f.app.inject({ method: 'GET', url: '/groups', cookies: { orbit_sid: cookie } });

    // Act
    const a1 = await get(a);
    const a2 = await get(a);
    const b1 = await get(b);
    const b2 = await get(b);
    const a3 = await get(a);

    // Assert — izinli yanıtlarda en sıkı anahtar tenant'tır (kalan 2 → 1 → 0)
    expect([a1, a2, b1].map((r) => r.statusCode)).toEqual([200, 200, 200]);
    expect([a1, a2, b1].map((r) => r.headers['ratelimit-remaining'])).toEqual(['2', '1', '0']);
    expect(rateHeaders(a1.headers)).toEqual({
      'ratelimit-limit': '60',
      'ratelimit-remaining': '2',
      'ratelimit-reset': '1',
      'ratelimit-policy': '60;w=60;burst=3',
    });
    expect(b2.statusCode).toBe(429);
    expect(b2.json().error.details).toEqual({ group: 'read', scope: 'tenant', retryAfterMs: 1000 });
    expect(b2.headers['retry-after']).toBe('1');
    expect(b2.headers['ratelimit-limit']).toBe('60');
    expect(b2.headers['ratelimit-policy']).toBe('60;w=60;burst=3');
    expect(a3.statusCode).toBe(429);
    expect(a3.json().error.details.scope).toBe('tenant');
  });
});

describe('E1 TRUST_PROXY: X-Forwarded-For handling for the IP key', () => {
  it('trustProxy:false ignores X-Forwarded-For — different XFF values share the socket-address bucket (4th is 429)', async () => {
    const f = await createFixture({
      devLogin: true,
      trustProxy: false,
      rateLimit: { policy: { auth: { perMinute: 60, burst: 3 } } },
    });
    try {
      f.addUser({ email: 'xff@acme.test' });
      const login = (xff: string) =>
        f.app.inject({
          method: 'POST',
          url: '/auth/dev/login',
          remoteAddress: '192.0.2.1',
          headers: { 'x-forwarded-for': xff },
          payload: { tenant: 'acme', email: 'xff@acme.test' },
        });

      const responses = [
        await login('203.0.113.1'),
        await login('203.0.113.2'),
        await login('203.0.113.3'),
        await login('203.0.113.4'),
      ];

      expect(responses.map((r) => r.statusCode)).toEqual([200, 200, 200, 429]);
      expect(responses[3]!.json().error.details).toEqual({
        group: 'auth',
        scope: 'ip',
        retryAfterMs: 1000,
      });
    } finally {
      await f.app.close();
    }
  });

  it('trustProxy: CIDR list keys on the first untrusted hop from the right (what the proxy saw) — a client-written leftmost XFF value cannot open a fresh bucket', async () => {
    // proxy (10.0.0.1, güvenilir) XFF'e EKLER: "<istemcinin yazdığı>, <proxy'nin gördüğü>" → ip = 203.0.113.5
    const f = await createFixture({
      devLogin: true,
      trustProxy: ['10.0.0.0/8'],
      rateLimit: { policy: { auth: { perMinute: 60, burst: 3 } } },
    });
    try {
      f.addUser({ email: 'xff1@acme.test' });
      const login = (xff: string) =>
        f.app.inject({
          method: 'POST',
          url: '/auth/dev/login',
          remoteAddress: '10.0.0.1',
          headers: { 'x-forwarded-for': xff },
          payload: { tenant: 'acme', email: 'xff1@acme.test' },
        });

      const responses = [
        await login('198.51.100.1, 203.0.113.5'),
        await login('198.51.100.2, 203.0.113.5'),
        await login('198.51.100.3, 203.0.113.5'),
        await login('198.51.100.4, 203.0.113.5'),
      ];
      expect(responses.map((r) => r.statusCode)).toEqual([200, 200, 200, 429]);
      expect(responses[3]!.json().error.details).toEqual({
        group: 'auth',
        scope: 'ip',
        retryAfterMs: 1000,
      });
      // proxy'nin gördüğü FARKLI istemci → kendi kovası (dolu başlar)
      const other = await login('198.51.100.1, 203.0.113.6');
      expect(other.statusCode).toBe(200);
      expect(other.headers['ratelimit-remaining']).toBe('2');
    } finally {
      await f.app.close();
    }
  });

  it('trustProxy:true keys on the LEFTMOST X-Forwarded-For hop (client-selectable — production config rejects it): A passes 3, B passes 1, A’s 4th is 429', async () => {
    const f = await createFixture({
      devLogin: true,
      trustProxy: true,
      rateLimit: { policy: { auth: { perMinute: 60, burst: 3 } } },
    });
    try {
      f.addUser({ email: 'xff2@acme.test' });
      const login = (xff: string) =>
        f.app.inject({
          method: 'POST',
          url: '/auth/dev/login',
          remoteAddress: '192.0.2.1',
          headers: { 'x-forwarded-for': xff },
          payload: { tenant: 'acme', email: 'xff2@acme.test' },
        });

      const a = [
        await login('203.0.113.1'),
        await login('203.0.113.1'),
        await login('203.0.113.1'),
      ];
      const b = await login('203.0.113.2');
      const a4 = await login('203.0.113.1');

      expect(a.map((r) => r.statusCode)).toEqual([200, 200, 200]);
      expect(b.statusCode).toBe(200);
      expect(b.headers['ratelimit-remaining']).toBe('2'); // ayrı kova: dolu başlar
      expect(a4.statusCode).toBe(429);
      expect(a4.json().error.details.scope).toBe('ip');
    } finally {
      await f.app.close();
    }
  });

  // BL-125 belgeleyici: `/0` CIDR'ı `trustProxy: true` gibi "her hop güvenilir" DEĞİL — Fastify 5 / @fastify/proxy-addr 5
  // `parseipNotation` `range <= 0` için boot'ta TypeError fırlatır (`fastify()` yapıcısı, `buildApp` `Fastify({...})`).
  // Yani config `/0`'ı kabul edince sonuç XFF atlatması değil, config'in kendi sözleşmesinin ("proxy-addr TypeError'ı
  // yerine okunur hata", config.ts `isTrustProxyValue`) dışında okunmaz bir boot çökmesidir; `/0` config'de reddedilmeli.
  it.each(['0.0.0.0/0', '::/0'])(
    'trustProxy: ["%s"] does NOT behave like `true` — Fastify refuses to boot (TypeError "invalid range on address"), which is why config must reject a /0 prefix itself (BL-125)',
    async (cidr) => {
      // Arrange + Act — `trustProxy: true` senaryosunun aynısı (leftmost XFF kovası) hiç koşamaz: uygulama kurulamaz
      const boot = createFixture({
        devLogin: true,
        trustProxy: [cidr],
        rateLimit: { policy: { auth: { perMinute: 60, burst: 3 } } },
      });

      // Assert
      await expect(boot).rejects.toBeInstanceOf(TypeError);
      await expect(boot).rejects.toThrow(`invalid range on address: ${cidr}`);
    },
  );
});

describe('rate-limit plugin: limiter failure (Redis down) — fail-open with fallback, fail-closed for auth', () => {
  it('read falls back to the in-memory limiter with the ×0.5 policy (burst 4 → 2): 2 pass, the 3rd is 429; exactly one WARN', async () => {
    const f = await createFixture({
      captureLogs: true,
      rateLimit: {
        policy: { read: { perMinute: 600, burst: 4 } },
        limiter: failing,
        fallback: createMemoryRateLimiter(),
      },
    });
    try {
      const cookie = await f.cookieFor(f.addUser({ email: 'fb@acme.test' }));
      const get = () =>
        f.app.inject({ method: 'GET', url: '/groups', cookies: { orbit_sid: cookie } });

      const responses = [await get(), await get(), await get()];

      expect(responses.map((r) => r.statusCode)).toEqual([200, 200, 429]);
      expect(rateHeaders(responses[0]!.headers)).toEqual({
        'ratelimit-limit': '300',
        'ratelimit-remaining': '1',
        'ratelimit-reset': '1',
        'ratelimit-policy': '300;w=60;burst=2',
      });
      expect(responses[2]!.json().error.details).toEqual({
        group: 'read',
        scope: 'actor',
        retryAfterMs: 200, // ölçekli T = 60000 / 300
      });
      expect(responses[2]!.headers['retry-after']).toBe('1');
      const warns = f.logs.filter((l) => l.level === 40);
      expect(warns).toHaveLength(1); // 30 sn seyreltme
      expect(warns[0]!.msg).toMatch(/instance-yerel yedek/);
    } finally {
      await f.app.close();
    }
  });

  it('auth never falls back: public dev-login and token minting answer 429 LIMITER_UNAVAILABLE with Retry-After 5', async () => {
    const f = await createFixture({
      captureLogs: true,
      devLogin: true,
      rateLimit: { limiter: failing, fallback: createMemoryRateLimiter() },
    });
    try {
      const hank = f.addUser({ email: 'hank@acme.test' });
      const cookie = await f.cookieFor(hank);

      const login = await f.app.inject({
        method: 'POST',
        url: '/auth/dev/login',
        remoteAddress: '10.0.0.5',
        payload: { tenant: 'acme', email: 'hank@acme.test' },
      });
      const mint = await f.app.inject({
        method: 'POST',
        url: '/me/api-tokens',
        cookies: { orbit_sid: cookie },
        headers: f.csrfFor(cookie),
        payload: { name: 'ci', scopes: ['read'] },
      });

      expect(login.statusCode).toBe(429);
      expect(login.json()).toEqual({
        error: {
          code: 'RATE_LIMITED',
          message: 'Rate limiter unavailable',
          details: {
            group: 'auth',
            scope: 'ip',
            reason: 'LIMITER_UNAVAILABLE',
            retryAfterMs: 5000,
          },
          requestId: login.headers['x-request-id'],
        },
      });
      expect(login.headers['retry-after']).toBe('5');
      expect(noRateHeaders(login.headers)).toBe(true);
      expect(mint.statusCode).toBe(429);
      expect(mint.json().error.details).toEqual({
        group: 'auth',
        scope: 'actor',
        reason: 'LIMITER_UNAVAILABLE',
        retryAfterMs: 5000,
      });
      expect(mint.headers['retry-after']).toBe('5');
      const warns = f.logs.filter((l) => l.level === 40);
      expect(warns).toHaveLength(1);
      expect(warns[0]!.msg).toMatch(/fail-closed/);
    } finally {
      await f.app.close();
    }
  });

  it('without a fallback limiter every group is fail-closed: GET /groups is 429 LIMITER_UNAVAILABLE scope actor', async () => {
    const f = await createFixture({ rateLimit: { limiter: failing } });
    try {
      const cookie = await f.cookieFor(f.addUser({ email: 'nofb@acme.test' }));

      const res = await f.app.inject({
        method: 'GET',
        url: '/groups',
        cookies: { orbit_sid: cookie },
      });

      expect(res.statusCode).toBe(429);
      expect(res.json().error.details).toEqual({
        group: 'read',
        scope: 'actor',
        reason: 'LIMITER_UNAVAILABLE',
        retryAfterMs: 5000,
      });
      expect(res.headers['retry-after']).toBe('5');
    } finally {
      await f.app.close();
    }
  });
});

describe('rate-limit plugin: enabled:false', () => {
  it('registers nothing: no RateLimit-* headers and never 429 even far beyond the burst', async () => {
    const f = await createFixture({
      rateLimit: { enabled: false, policy: { read: { perMinute: 60, burst: 1 } } },
    });
    try {
      const cookie = await f.cookieFor(f.addUser({ email: 'off@acme.test' }));
      for (let i = 0; i < 5; i += 1) {
        const res = await f.app.inject({
          method: 'GET',
          url: '/groups',
          cookies: { orbit_sid: cookie },
        });
        expect(res.statusCode).toBe(200);
        expect(noRateHeaders(res.headers)).toBe(true);
      }
    } finally {
      await f.app.close();
    }
  });
});

/**
 * A5b · BG-48 (karar b1, ADR-0006 §3): Bearer ve oturum aynı aktör kovasını paylaşınca sızan bir token, sahibinin
 * tarayıcı oturumunu `auth`/`write` kovasında boğar (token basma, token iptali). Yeni anahtar şeması:
 *   oturum  `{prefix}:{tenantId}:{userId}:{group}`          (DEĞİŞMEZ)
 *   Bearer  `{prefix}:{tenantId}:{userId}:bearer:{group}`   (kullanıcının TÜM token'ları ortak — basarak çoğaltma yok)
 *   tenant  `{prefix}:{tenantId}:_all`                      (ikisinde ortak — tenant tavanı değişmez)
 *   kimliksiz `{prefix}:ip:{ip}:{group}`                    (DEĞİŞMEZ)
 */
describe('BG-48: Bearer and session actor buckets are separate; tenant bucket stays shared', () => {
  let f: Fixture;
  let limiter: ReturnType<typeof recording>;
  beforeAll(async () => {
    limiter = recording(createMemoryRateLimiter());
    f = await createFixture({ devLogin: true, rateLimit: { policy: SMALL, limiter } });
  });
  afterAll(() => f.app.close());

  const mint = async (
    session: Awaited<ReturnType<Fixture['sessionFor']>>,
    name: string,
    scopes: string[],
  ): Promise<{ token: string; id: string }> => {
    const res = await f.app.inject({
      method: 'POST',
      url: '/me/api-tokens',
      cookies: session.cookies,
      headers: session.csrf,
      payload: { name, scopes },
    });
    expect(res.statusCode, res.body).toBe(201);
    return { token: res.json().token as string, id: res.json().id as string };
  };
  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
  const lastKeys = () => limiter.calls.at(-1)!.map((k) => k.key);

  it('a leaked token exhausting the auth bucket with 403 SESSION_REQUIRED mints does not block the owner: cookie POST /me/api-tokens → 201', async () => {
    // Arrange — sahibi 1 token basar (oturum auth kovası: 1/3)
    const owner = f.addUser({ email: 'bg48-auth@acme.test' });
    const session = await f.sessionFor(owner);
    const leaked = await mint(session, 'leaked', ['read']);
    const spam = () =>
      f.app.inject({
        method: 'POST',
        url: '/me/api-tokens',
        headers: bearer(leaked.token),
        payload: { name: 'escalate', scopes: ['admin'] },
      });

    // Act — Bearer kendi kovasını 429'a kadar tüketir
    const bearerResponses = [await spam(), await spam(), await spam(), await spam()];
    const cookieMint = await f.app.inject({
      method: 'POST',
      url: '/me/api-tokens',
      cookies: session.cookies,
      headers: session.csrf,
      payload: { name: 'after-spam', scopes: ['read'] },
    });

    // Assert
    expect(bearerResponses.at(-1)!.statusCode).toBe(429);
    expect(bearerResponses.at(-1)!.json().error.details).toMatchObject({
      group: 'auth',
      scope: 'actor',
    });
    expect(
      cookieMint.statusCode,
      `bearer: ${bearerResponses.map((r) => r.statusCode).join(',')} · cookie: ${cookieMint.body}`,
    ).toBe(201);
  });

  it('a leaked write token exhausting the write bucket does not block the owner revoking it: cookie DELETE /me/api-tokens/:id → 204', async () => {
    // Arrange
    const owner = f.addUser({ email: 'bg48-write@acme.test' });
    const session = await f.sessionFor(owner);
    const leaked = await mint(session, 'leaked-write', ['write']);
    const spam = () =>
      f.app.inject({
        method: 'DELETE',
        url: `/me/api-tokens/${uuidv7()}`,
        headers: bearer(leaked.token),
      });

    // Act
    const bearerResponses = [await spam(), await spam(), await spam(), await spam()];
    const revoke = await f.app.inject({
      method: 'DELETE',
      url: `/me/api-tokens/${leaked.id}`,
      cookies: session.cookies,
      headers: session.csrf,
    });

    // Assert
    expect(bearerResponses.at(-1)!.statusCode).toBe(429);
    expect(bearerResponses.at(-1)!.json().error.details).toMatchObject({
      group: 'write',
      scope: 'actor',
    });
    expect(
      revoke.statusCode,
      `bearer: ${bearerResponses.map((r) => r.statusCode).join(',')} · cookie: ${revoke.body}`,
    ).toBe(204);
  });

  it('Bearer requests use {prefix}:{tenant}:{user}:bearer:{group} plus the shared tenant key', async () => {
    // Arrange
    const owner = f.addUser({ email: 'bg48-key@acme.test' });
    const { token } = await mint(await f.sessionFor(owner), 'key', ['read']);

    // Act
    await f.app.inject({ method: 'GET', url: '/groups', headers: bearer(token) });

    // Assert
    expect(lastKeys()).toEqual([
      `orbit:rl:${f.tenantId}:${owner}:bearer:read`,
      `orbit:rl:${f.tenantId}:_all`,
    ]);
  });

  it('two different tokens of the same user share one actor bucket key — minting more tokens does not multiply the budget (lock)', async () => {
    // Arrange
    const owner = f.addUser({ email: 'bg48-two@acme.test' });
    const session = await f.sessionFor(owner);
    const first = await mint(session, 'one', ['read']);
    const second = await mint(session, 'two', ['read']);

    // Act
    await f.app.inject({ method: 'GET', url: '/groups', headers: bearer(first.token) });
    const keysFirst = lastKeys();
    await f.app.inject({ method: 'GET', url: '/groups', headers: bearer(second.token) });
    const keysSecond = lastKeys();

    // Assert
    expect(keysSecond).toEqual(keysFirst);
    expect(keysFirst.join(' ')).not.toContain(first.id);
    expect(keysSecond.join(' ')).not.toContain(second.id);
  });

  it('a session request keeps the old actor key {prefix}:{tenant}:{user}:{group} (lock)', async () => {
    // Arrange
    const owner = f.addUser({ email: 'bg48-session@acme.test' });
    const session = await f.sessionFor(owner);

    // Act
    await f.app.inject({ method: 'GET', url: '/groups', cookies: session.cookies });

    // Assert
    expect(lastKeys()).toEqual([
      `orbit:rl:${f.tenantId}:${owner}:read`,
      `orbit:rl:${f.tenantId}:_all`,
    ]);
  });

  it('an unauthenticated request keeps the exact IP key orbit:rl:ip:<ip>:auth (lock)', async () => {
    // Arrange
    f.addUser({ email: 'bg48-ip@acme.test' });

    // Act
    await f.app.inject({
      method: 'POST',
      url: '/auth/dev/login',
      remoteAddress: '10.0.0.48',
      payload: { tenant: 'acme', email: 'bg48-ip@acme.test' },
    });

    // Assert
    expect(lastKeys()).toEqual(['orbit:rl:ip:10.0.0.48:auth']);
  });
});

describe('BG-48: the tenant total is shared by Bearer and session (the ceiling does not change)', () => {
  it('a Bearer token exhausting the tenant bucket makes the same user’s session request 429 scope tenant (lock)', async () => {
    // Arrange — tenant burst 3; aktör kovaları geniş
    const f = await createFixture({
      rateLimit: {
        policy: {
          auth: { perMinute: 600, burst: 100 },
          read: { perMinute: 600, burst: 100 },
          tenant: { perMinute: 60, burst: 3 },
        },
      },
    });
    try {
      const owner = f.addUser({ email: 'bg48-tenant@acme.test' });
      const session = await f.sessionFor(owner);
      const minted = await f.app.inject({
        method: 'POST',
        url: '/me/api-tokens',
        cookies: session.cookies,
        headers: session.csrf,
        payload: { name: 'tenant', scopes: ['read'] },
      }); // tenant kovası: 1/3
      expect(minted.statusCode).toBe(201);
      const token = minted.json().token as string;
      const viaBearer = () =>
        f.app.inject({
          method: 'GET',
          url: '/groups',
          headers: { authorization: `Bearer ${token}` },
        });

      // Act
      const bearerResponses = [await viaBearer(), await viaBearer(), await viaBearer()];
      const viaSession = await f.app.inject({
        method: 'GET',
        url: '/groups',
        cookies: session.cookies,
      });

      // Assert
      expect(bearerResponses.map((r) => r.statusCode)).toEqual([200, 200, 429]);
      expect(bearerResponses[2]!.json().error.details).toMatchObject({ scope: 'tenant' });
      expect(viaSession.statusCode).toBe(429);
      expect(viaSession.json().error.details).toMatchObject({ group: 'read', scope: 'tenant' });
    } finally {
      await f.app.close();
    }
  });
});
