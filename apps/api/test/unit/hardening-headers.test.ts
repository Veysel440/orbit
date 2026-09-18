import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildApp } from '../../src/app.js';
import { loadConfig, parseOrigins } from '../../src/config.js';
import { createFixture, type Fixture } from './fixture.js';

const WEB = 'http://localhost:3000';
const OTHER = 'https://evil.example';

describe('security headers (ADR-0005 E3, helmet JSON-API profile)', () => {
  let f: Fixture;
  beforeAll(async () => {
    f = await createFixture({ cors: { origins: [WEB] } });
  });
  afterAll(() => f.app.close());

  it('every response carries the JSON-API header set; HSTS absent without TLS (secure=false)', async () => {
    for (const url of ['/health', '/me', '/nope']) {
      const res = await f.app.inject({ method: 'GET', url });
      const h = res.headers;
      expect(h['content-security-policy'], url).toBe("default-src 'none';frame-ancestors 'none'");
      expect(h['x-content-type-options'], url).toBe('nosniff');
      expect(h['x-frame-options'], url).toBe('DENY');
      expect(h['referrer-policy'], url).toBe('no-referrer');
      expect(h['cross-origin-resource-policy'], url).toBe('same-site');
      expect(h['x-dns-prefetch-control'], url).toBe('off');
      expect(h['strict-transport-security'], url).toBeUndefined();
      expect(h['x-powered-by'], url).toBeUndefined();
    }
  });

  it('HSTS (1 year, includeSubDomains) only when the cookie is Secure (TLS deployment)', async () => {
    const secure = await createFixture({ secure: true });
    try {
      const res = await secure.app.inject({ method: 'GET', url: '/health' });
      expect(res.headers['strict-transport-security']).toBe('max-age=31536000; includeSubDomains');
    } finally {
      await secure.app.close();
    }
    // yalnızca /health olan duman uygulaması da başlıkları taşır (deps yok → HSTS yok)
    const smoke = await buildApp({ logger: false });
    try {
      const res = await smoke.inject({ method: 'GET', url: '/health' });
      expect(res.headers['content-security-policy']).toBe(
        "default-src 'none';frame-ancestors 'none'",
      );
      expect(res.headers['strict-transport-security']).toBeUndefined();
    } finally {
      await smoke.close();
    }
  });
});

describe('CORS allowlist (ADR-0005 E2)', () => {
  let f: Fixture;
  beforeAll(async () => {
    f = await createFixture({ cors: { origins: [WEB] } });
  });
  afterAll(() => f.app.close());

  it('allowlisted origin → Access-Control-Allow-Origin (exact) + credentials + Vary: Origin + exposed headers', async () => {
    const res = await f.app.inject({ method: 'GET', url: '/health', headers: { origin: WEB } });
    expect(res.statusCode).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBe(WEB);
    expect(res.headers['access-control-allow-credentials']).toBe('true');
    expect(String(res.headers['vary'])).toMatch(/Origin/);
    expect(String(res.headers['access-control-expose-headers'])).toBe(
      'x-request-id, ratelimit-limit, ratelimit-remaining, ratelimit-reset, ratelimit-policy, retry-after',
    );
  });

  it('foreign origin → request is served but no CORS headers (browser cannot read); no origin → no headers', async () => {
    const foreign = await f.app.inject({
      method: 'GET',
      url: '/health',
      headers: { origin: OTHER },
    });
    expect(foreign.statusCode).toBe(200);
    expect(foreign.headers['access-control-allow-origin']).toBeUndefined();
    expect(foreign.headers['access-control-allow-credentials']).toBeUndefined();
    const none = await f.app.inject({ method: 'GET', url: '/health' });
    expect(none.headers['access-control-allow-origin']).toBeUndefined();
    // yansıtma yok: origin allowlist'e benzer ama farklı (alt alan, port, şema)
    for (const origin of [
      'http://localhost:3001',
      'https://localhost:3000',
      'http://localhost:3000.evil.example',
    ]) {
      const res = await f.app.inject({ method: 'GET', url: '/health', headers: { origin } });
      expect(res.headers['access-control-allow-origin'], origin).toBeUndefined();
    }
  });

  it('preflight: 204 without credentials, before authenticate/rate-limit; allows X-CSRF-Token and the mutation methods; max-age 600', async () => {
    const preflight = await f.app.inject({
      method: 'OPTIONS',
      url: '/groups',
      headers: {
        origin: WEB,
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type, x-csrf-token',
      },
    });
    expect(preflight.statusCode).toBe(204);
    expect(preflight.headers['access-control-allow-origin']).toBe(WEB);
    expect(String(preflight.headers['access-control-allow-methods'])).toBe(
      'GET, HEAD, POST, PUT, PATCH, DELETE',
    );
    expect(String(preflight.headers['access-control-allow-headers'])).toBe(
      'content-type, authorization, x-csrf-token',
    );
    expect(preflight.headers['access-control-max-age']).toBe('600');
    expect(preflight.headers['ratelimit-limit']).toBeUndefined();
    expect(preflight.headers['set-cookie']).toBeUndefined();
    // yabancı origin preflight: kimlik istemez, ama izin başlığı da yok
    const foreign = await f.app.inject({
      method: 'OPTIONS',
      url: '/groups',
      headers: { origin: OTHER, 'access-control-request-method': 'POST' },
    });
    // @fastify/cors listede olmayan origin için preflight'ı yanıtlamaz; istek `OPTIONS *` catch-all'a düşer ve
    // kimlik/limit/tenant istemeden (isPreflightPassthrough) 404 olur — 401 DEĞİL (sözleşme burada sabit)
    expect(foreign.statusCode).toBe(404);
    const noOrigin = await f.app.inject({ method: 'OPTIONS', url: '/groups' });
    expect(noOrigin.statusCode).toBe(404);
    expect(foreign.headers['access-control-allow-origin']).toBeUndefined();
    expect(foreign.headers['access-control-allow-methods']).toBeUndefined();
  });

  it('actual cookie mutation from the allowlisted origin still needs the CSRF token (CORS is not the CSRF defence)', async () => {
    const admin = f.addUser({ email: 'cors-admin@acme.test', isTenantAdmin: true });
    const session = await f.sessionFor(admin);
    const noToken = await f.app.inject({
      method: 'POST',
      url: '/groups',
      cookies: session.cookies,
      headers: { origin: WEB },
      payload: { name: 'cors' },
    });
    expect(noToken.statusCode).toBe(403);
    expect(noToken.headers['access-control-allow-origin']).toBe(WEB); // hata yanıtı da okunabilir
    const ok = await f.app.inject({
      method: 'POST',
      url: '/groups',
      cookies: session.cookies,
      headers: { origin: WEB, ...session.csrf },
      payload: { name: 'cors' },
    });
    expect(ok.statusCode).toBe(201);
  });

  it('without a cors config (test smoke) no CORS headers are emitted', async () => {
    const plain = await createFixture();
    try {
      const res = await plain.app.inject({
        method: 'GET',
        url: '/health',
        headers: { origin: WEB },
      });
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
    } finally {
      await plain.app.close();
    }
  });
});

describe('CORS_ORIGINS config', () => {
  const base = {
    DATABASE_URL: 'postgresql://orbit_app:orbit_app@localhost:5433/orbit_dev',
    REDIS_URL: 'redis://localhost:6379',
    AUTH_SECRET: 'a'.repeat(32),
    AUTH_DEV_LOGIN: 'true',
  };

  it('defaults to the WEB_URL origin; accepts a comma list (trim, trailing slash, dedupe)', () => {
    expect(loadConfig({ ...base }).CORS_ORIGINS).toEqual(['http://localhost:3000']);
    expect(loadConfig({ ...base, WEB_URL: 'https://app.orbit.example/' }).CORS_ORIGINS).toEqual([
      'https://app.orbit.example',
    ]);
    expect(
      loadConfig({
        ...base,
        CORS_ORIGINS:
          ' https://app.orbit.example/, http://localhost:3000 ,https://app.orbit.example',
      }).CORS_ORIGINS,
    ).toEqual(['https://app.orbit.example', 'http://localhost:3000']);
  });

  it.each([
    ['wildcard', '*'],
    ['path', 'https://app.orbit.example/login'],
    ['not a url', 'app.orbit.example'],
    ['non-http scheme', 'ftp://app.orbit.example'],
    ['empty list', ' , '],
  ])('rejects %s', (_label, value) => {
    expect(() => loadConfig({ ...base, CORS_ORIGINS: value })).toThrow(/CORS_ORIGINS/);
    expect(parseOrigins(value).ok).toBe(false);
  });
});
