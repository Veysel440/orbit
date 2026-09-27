import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, expectTypeOf, it } from 'vitest';

import { type ApiConfig, apiEnvObject, isTrustProxyValue, loadConfig } from '../../src/config.js';

const APP_URL = 'postgresql://orbit_app:orbit_app@localhost:5433/orbit_dev';
const MIGRATOR_URL = 'postgresql://orbit_migrator:orbit_migrator@localhost:5433/orbit_dev';
const SECRET = 'a'.repeat(32);
const REDIS = 'redis://localhost:6379';
/** Prod senaryoları için (ADR-0005 E5: parolasız redis:// production'da reddedilir). */
const SECURE_REDIS = 'rediss://redis.internal:6380';
const PROD_WEB = 'https://app.orbit.example';
/** A5b BL-141: production'da `API_PUBLIC_URL` zorunlu (https + yerel host dışı); prod fikstürlerinin hepsi taşır. */
const PROD_API = 'https://api.orbit.example';
/** Zorunlu asgari: DB + Redis + AUTH_SECRET; OIDC yerine dev-login (yerel geliştirme senaryosu). */
const MINIMAL = {
  DATABASE_URL: APP_URL,
  REDIS_URL: REDIS,
  AUTH_SECRET: SECRET,
  AUTH_DEV_LOGIN: 'true',
};

describe('loadConfig', () => {
  it('applies defaults on top of the minimal required set', () => {
    expect(loadConfig(MINIMAL)).toEqual({
      NODE_ENV: 'development',
      LOG_LEVEL: 'info',
      API_HOST: '0.0.0.0',
      API_PORT: 4000,
      TRUST_PROXY: false,
      DATABASE_URL: APP_URL,
      REDIS_URL: REDIS,
      REDIS_COMMAND_TIMEOUT_MS: 50,
      REDIS_ALLOW_INSECURE: false,
      DB_STATEMENT_TIMEOUT_MS: 5000,
      DB_IDLE_IN_TX_TIMEOUT_MS: 10_000,
      RATE_LIMIT_ENABLED: true,
      RATE_LIMIT_AUTH: { perMinute: 5, burst: 5 },
      RATE_LIMIT_READ: { perMinute: 600, burst: 100 },
      RATE_LIMIT_WRITE: { perMinute: 120, burst: 30 },
      RATE_LIMIT_ADMIN: { perMinute: 60, burst: 20 },
      RATE_LIMIT_TENANT: { perMinute: 3000, burst: 500 },
      AUTH_SECRET: SECRET,
      AUTH_COOKIE_SECURE: false,
      AUTH_DEV_LOGIN: true,
      API_PUBLIC_URL: 'http://localhost:4000',
      WEB_URL: 'http://localhost:3000',
      CORS_ORIGINS: ['http://localhost:3000'],
      OIDC_REDIRECT_URI: 'http://localhost:4000/auth/oidc/callback',
      OIDC_SCOPES: 'openid email profile',
      OIDC_TRUST_EMAIL: false,
      SESSION_TTL_DAYS: 30,
      SESSION_IDLE_DAYS: 7,
    });
  });

  it('coerces and validates values', () => {
    const config = loadConfig({
      ...MINIMAL,
      NODE_ENV: 'test',
      API_PORT: '4100',
      LOG_LEVEL: 'silent',
      TRUST_PROXY: '10.0.0.0/8, 127.0.0.1',
      OIDC_REDIRECT_URI: 'https://api.orbit.example/auth/oidc/callback',
    });

    expect(config.API_PORT).toBe(4100);
    expect(config.NODE_ENV).toBe('test');
    expect(config.TRUST_PROXY).toEqual(['10.0.0.0/8', '127.0.0.1']);
    expect(config.OIDC_REDIRECT_URI).toBe('https://api.orbit.example/auth/oidc/callback');
  });

  it('TRUST_PROXY: boolean or validated ip/cidr list (hop counts rejected — Fastify treats numbers as fail-closed); `true` is rejected in production (X-Forwarded-For becomes client-selectable)', () => {
    expect(loadConfig({ ...MINIMAL, TRUST_PROXY: 'true' }).TRUST_PROXY).toBe(true); // prod dışı serbest
    expect(
      loadConfig({ ...MINIMAL, TRUST_PROXY: 'loopback, 10.0.0.0/8, ::1' }).TRUST_PROXY,
    ).toEqual(['loopback', '10.0.0.0/8', '::1']);
    for (const bad of ['1', '10.0.0.0/33', 'proxy.internal', '10.0.0.1/8/1', 'yes']) {
      expect(() => loadConfig({ ...MINIMAL, TRUST_PROXY: bad }), bad).toThrow(/TRUST_PROXY/);
    }
    const production = {
      DATABASE_URL: APP_URL,
      REDIS_URL: SECURE_REDIS,
      WEB_URL: PROD_WEB,
      API_PUBLIC_URL: PROD_API,
      AUTH_SECRET: SECRET,
      OIDC_ISSUER: 'https://accounts.google.com',
      OIDC_CLIENT_ID: 'cid',
      OIDC_CLIENT_SECRET: 'csecret',
      NODE_ENV: 'production',
    };
    expect(() => loadConfig({ ...production, TRUST_PROXY: 'true' })).toThrow(
      /TRUST_PROXY.*istemci seçimli/,
    );
    expect(loadConfig({ ...production, TRUST_PROXY: '10.0.0.0/8' }).TRUST_PROXY).toEqual([
      '10.0.0.0/8',
    ]);
    expect(loadConfig({ ...production }).TRUST_PROXY).toBe(false);
  });

  describe('TRUST_PROXY: a /0 CIDR prefix means "trust every hop" — the same as `true` (BL-125)', () => {
    const production = {
      DATABASE_URL: APP_URL,
      REDIS_URL: SECURE_REDIS,
      WEB_URL: PROD_WEB,
      API_PUBLIC_URL: PROD_API,
      AUTH_SECRET: SECRET,
      OIDC_ISSUER: 'https://accounts.google.com',
      OIDC_CLIENT_ID: 'cid',
      OIDC_CLIENT_SECRET: 'csecret',
      NODE_ENV: 'production',
    };
    /** Prefix 0 (her biçimde) ve IPv6 üst sınır +1; `/33` (IPv4 üst sınır +1) yukarıdaki listede. */
    const ZERO_PREFIX = [
      ['IPv4 /0', '0.0.0.0/0'],
      ['IPv6 /0', '::/0'],
      ['/0 after a valid entry', '10.0.0.0/8, 0.0.0.0/0'],
      ['/0 before a valid entry', '::/0, 10.0.0.0/8'],
      ['/00 (leading zero, still prefix 0)', '0.0.0.0/00'],
      ['IPv6 prefix above 128', '::/129'],
    ] as const;
    /** Prefix sınırı 1 ve 32/128 dahil; prefix'siz ip; ad kısayolu. */
    const ACCEPTED = [
      '0.0.0.0/1',
      '::/1',
      '10.0.0.0/8',
      '::1',
      '10.0.0.1',
      'loopback',
      '10.0.0.0/32',
      '::/128',
    ] as const;

    it.each(ZERO_PREFIX)(
      'rejects %s (%s) outside production, naming the variable — `true` exists for "trust every hop"',
      (_, value) => {
        expect(() => loadConfig({ ...MINIMAL, TRUST_PROXY: value })).toThrow(/TRUST_PROXY/);
      },
    );

    it.each(ZERO_PREFIX)('rejects %s (%s) in production, naming the variable', (_, value) => {
      expect(() => loadConfig({ ...production, TRUST_PROXY: value })).toThrow(/TRUST_PROXY/);
    });

    it('production still accepts a real proxy CIDR next to the /0 rejection (control)', () => {
      expect(() => loadConfig({ ...production, TRUST_PROXY: '0.0.0.0/0' })).toThrow(/TRUST_PROXY/);
      expect(loadConfig({ ...production, TRUST_PROXY: '10.0.0.0/8' }).TRUST_PROXY).toEqual([
        '10.0.0.0/8',
      ]);
    });

    it.each(ACCEPTED)(
      'accepts %s (prefix ≥ 1, bare ip or preset) as a single-item list',
      (value) => {
        expect(loadConfig({ ...MINIMAL, TRUST_PROXY: value }).TRUST_PROXY).toEqual([value]);
      },
    );

    it.each(ZERO_PREFIX)('isTrustProxyValue: %s (%s) is false', (_, value) => {
      expect(isTrustProxyValue(value)).toBe(false);
    });

    it.each([...ACCEPTED, 'true', 'false', '', ' 10.0.0.0/8 , loopback '])(
      'isTrustProxyValue: %j is true',
      (value) => {
        expect(isTrustProxyValue(value)).toBe(true);
      },
    );
  });

  it('AUTH_COOKIE_SECURE=false is a boot error in production (Secure/__Host- cookie + HSTS); allowed outside', () => {
    const production = {
      DATABASE_URL: APP_URL,
      REDIS_URL: SECURE_REDIS,
      WEB_URL: PROD_WEB,
      API_PUBLIC_URL: PROD_API,
      AUTH_SECRET: SECRET,
      OIDC_ISSUER: 'https://accounts.google.com',
      OIDC_CLIENT_ID: 'cid',
      OIDC_CLIENT_SECRET: 'csecret',
      NODE_ENV: 'production',
    };
    expect(() => loadConfig({ ...production, AUTH_COOKIE_SECURE: 'false' })).toThrow(
      /AUTH_COOKIE_SECURE.*HSTS/,
    );
    expect(loadConfig({ ...production, AUTH_COOKIE_SECURE: 'true' }).AUTH_COOKIE_SECURE).toBe(true);
    expect(loadConfig({ ...MINIMAL, AUTH_COOKIE_SECURE: 'false' }).AUTH_COOKIE_SECURE).toBe(false);
  });

  it('requires DATABASE_URL, REDIS_URL and a 32+ char AUTH_SECRET', () => {
    expect(() => loadConfig({})).toThrow(/DATABASE_URL/);
    expect(() => loadConfig({ DATABASE_URL: APP_URL, AUTH_DEV_LOGIN: 'true' })).toThrow(
      /AUTH_SECRET/,
    );
    // M7-P3: authz L2 cache için Redis zorunlu (fail-fast istemci; kesintide DB fallback)
    expect(() =>
      loadConfig({ DATABASE_URL: APP_URL, AUTH_SECRET: SECRET, AUTH_DEV_LOGIN: 'true' }),
    ).toThrow(/REDIS_URL/);
    expect(() => loadConfig({ ...MINIMAL, REDIS_URL: 'nope' })).toThrow(/REDIS_URL/);
    expect(() => loadConfig({ ...MINIMAL, AUTH_SECRET: 'short' })).toThrow(/AUTH_SECRET/);
  });

  it('fails loudly on invalid values, naming the variable', () => {
    expect(() => loadConfig({ ...MINIMAL, API_PORT: 'abc' })).toThrow(/API_PORT/);
    expect(() => loadConfig({ ...MINIMAL, NODE_ENV: 'staging' })).toThrow(/NODE_ENV/);
    expect(() => loadConfig({ ...MINIMAL, DATABASE_URL: 'not-a-url' })).toThrow(/DATABASE_URL/);
    expect(() => loadConfig({ ...MINIMAL, SESSION_IDLE_DAYS: '40' })).toThrow(/SESSION_IDLE_DAYS/);
  });

  it('OIDC is mandatory when dev login is off; dev login is impossible in production', () => {
    expect(() =>
      loadConfig({ DATABASE_URL: APP_URL, REDIS_URL: REDIS, AUTH_SECRET: SECRET }),
    ).toThrow(/OIDC_ISSUER/);
    const oidc = loadConfig({
      DATABASE_URL: APP_URL,
      REDIS_URL: SECURE_REDIS, // prod: E5 refine (parolasız redis:// reddedilir)
      WEB_URL: PROD_WEB, // prod: CORS allowlist https + localhost dışı
      API_PUBLIC_URL: PROD_API, // prod: zorunlu, https + yerel host dışı (A5b BL-141)
      AUTH_SECRET: SECRET,
      OIDC_ISSUER: 'https://accounts.google.com',
      OIDC_CLIENT_ID: 'cid',
      OIDC_CLIENT_SECRET: 'csecret',
      NODE_ENV: 'production',
    });
    expect(oidc.AUTH_DEV_LOGIN).toBe(false);
    expect(oidc.AUTH_COOKIE_SECURE).toBe(true); // prod varsayılanı
    expect(() => loadConfig({ ...MINIMAL, NODE_ENV: 'production' })).toThrow(/AUTH_DEV_LOGIN/);
    expect(loadConfig({ ...MINIMAL, AUTH_COOKIE_SECURE: 'true' }).AUTH_COOKIE_SECURE).toBe(true);
  });

  it('production with AUTH_DEV_LOGIN=true lists the missing OIDC_* in the same boot error', () => {
    // dev login prod'da reddedildiğine göre tek giriş yolu OIDC'dir; operatör iki eksikliği tek turda görmeli
    const boot = () =>
      loadConfig({
        ...MINIMAL,
        NODE_ENV: 'production',
        REDIS_URL: SECURE_REDIS,
        WEB_URL: PROD_WEB,
        API_PUBLIC_URL: PROD_API,
      });
    expect(boot).toThrow(/AUTH_DEV_LOGIN.*OIDC_ISSUER.*OIDC_CLIENT_ID.*OIDC_CLIENT_SECRET/);
    // OIDC tam verilmişse geriye yalnızca dev-login reddi kalır
    expect(() =>
      loadConfig({
        ...MINIMAL,
        NODE_ENV: 'production',
        REDIS_URL: SECURE_REDIS,
        WEB_URL: PROD_WEB,
        API_PUBLIC_URL: PROD_API,
        OIDC_ISSUER: 'https://accounts.google.com',
        OIDC_CLIENT_ID: 'cid',
        OIDC_CLIENT_SECRET: 'csecret',
      }),
    ).toThrow(/^Geçersiz API yapılandırması — AUTH_DEV_LOGIN: [^;]+$/);
  });
});

describe('rate limit configuration (ADR-0006 §3)', () => {
  it('parses RATE_LIMIT_<GROUP>="<per-minute>:<burst>" into { perMinute, burst }', () => {
    const config = loadConfig({ ...MINIMAL, RATE_LIMIT_READ: '10:2', RATE_LIMIT_TENANT: ' 90:9 ' });

    expect(config.RATE_LIMIT_READ).toEqual({ perMinute: 10, burst: 2 });
    expect(config.RATE_LIMIT_TENANT).toEqual({ perMinute: 90, burst: 9 });
    expect(config.RATE_LIMIT_AUTH).toEqual({ perMinute: 5, burst: 5 }); // dokunulmayan grup varsayılanda
  });

  it.each([
    ['missing burst', '600'],
    ['zero per-minute', '0:100'],
    ['zero burst', '600:0'],
    ['non-numeric', 'a:b'],
    ['three parts', '600:100:1'],
  ])('rejects a malformed spec (%s) naming the variable', (_, spec) => {
    expect(() => loadConfig({ ...MINIMAL, RATE_LIMIT_WRITE: spec })).toThrow(/RATE_LIMIT_WRITE/);
    expect(() => loadConfig({ ...MINIMAL, RATE_LIMIT_ADMIN: spec })).toThrow(/RATE_LIMIT_ADMIN/);
  });

  it('RATE_LIMIT_ENABLED=false is allowed outside production and reflected as a boolean', () => {
    expect(loadConfig({ ...MINIMAL, RATE_LIMIT_ENABLED: 'false' }).RATE_LIMIT_ENABLED).toBe(false);
    expect(
      loadConfig({ ...MINIMAL, NODE_ENV: 'test', RATE_LIMIT_ENABLED: 'false' }).RATE_LIMIT_ENABLED,
    ).toBe(false);
  });

  it('RATE_LIMIT_ENABLED=false in production is a boot error; a non-boolean value is rejected', () => {
    const production = {
      DATABASE_URL: APP_URL,
      REDIS_URL: SECURE_REDIS,
      WEB_URL: PROD_WEB,
      API_PUBLIC_URL: PROD_API,
      AUTH_SECRET: SECRET,
      OIDC_ISSUER: 'https://accounts.google.com',
      OIDC_CLIENT_ID: 'cid',
      OIDC_CLIENT_SECRET: 'csecret',
      NODE_ENV: 'production',
    };
    expect(loadConfig(production).RATE_LIMIT_ENABLED).toBe(true);
    expect(() => loadConfig({ ...production, RATE_LIMIT_ENABLED: 'false' })).toThrow(
      /RATE_LIMIT_ENABLED/,
    );
    expect(() => loadConfig({ ...MINIMAL, RATE_LIMIT_ENABLED: 'maybe' })).toThrow(
      /RATE_LIMIT_ENABLED/,
    );
  });
});

describe('the API can never connect with an RLS-bypassing role (ADR-0002)', () => {
  it('the env schema has no migrator DSN field at all', () => {
    const keys = Object.keys(apiEnvObject.shape);
    expect(keys).toContain('DATABASE_URL');
    expect(keys.filter((k) => /migrator/i.test(k))).toEqual([]);
    expectTypeOf<ApiConfig>().not.toHaveProperty('DATABASE_URL_MIGRATOR');
  });

  it('drops DATABASE_URL_MIGRATOR from the environment instead of exposing it', () => {
    const config = loadConfig({ ...MINIMAL, DATABASE_URL_MIGRATOR: MIGRATOR_URL });

    expect(config).not.toHaveProperty('DATABASE_URL_MIGRATOR');
    expect(JSON.stringify(config)).not.toContain('orbit_migrator');
  });

  it('rejects a DATABASE_URL that uses the migrator or the postgres superuser', () => {
    expect(() => loadConfig({ ...MINIMAL, DATABASE_URL: MIGRATOR_URL })).toThrow(
      /DATABASE_URL.*orbit_app/,
    );
    expect(() =>
      loadConfig({
        ...MINIMAL,
        DATABASE_URL: 'postgresql://postgres:postgres@localhost:5433/orbit_dev',
      }),
    ).toThrow(/DATABASE_URL.*orbit_app/);
  });

  it('no source file under apps/api/src references the migrator DSN or role', () => {
    const srcDir = join(import.meta.dirname, '..', '..', 'src');
    const files = readdirSync(srcDir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
      .map((entry) => join(entry.parentPath, entry.name));

    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const source = readFileSync(file, 'utf8');
      expect(source, file).not.toMatch(/DATABASE_URL_MIGRATOR|orbit_migrator/);
    }
  });
});

describe('Redis AUTH/TLS and DB timeouts (ADR-0005 E5/E6)', () => {
  const production = {
    DATABASE_URL: APP_URL,
    WEB_URL: PROD_WEB,
    API_PUBLIC_URL: PROD_API,
    AUTH_SECRET: SECRET,
    OIDC_ISSUER: 'https://accounts.google.com',
    OIDC_CLIENT_ID: 'cid',
    OIDC_CLIENT_SECRET: 'csecret',
    NODE_ENV: 'production',
  };

  it('production rejects a plain redis:// URL without a password; rediss:// or a password passes', () => {
    expect(() => loadConfig({ ...production, REDIS_URL: 'redis://redis.internal:6379' })).toThrow(
      /REDIS_URL.*rediss:\/\/.*parola/,
    );
    expect(loadConfig({ ...production, REDIS_URL: 'rediss://redis.internal:6380' }).REDIS_URL).toBe(
      'rediss://redis.internal:6380',
    );
    expect(
      loadConfig({ ...production, REDIS_URL: 'redis://:change-me@redis.internal:6379' }).REDIS_URL,
    ).toBe('redis://:change-me@redis.internal:6379');
  });

  it('REDIS_ALLOW_INSECURE=true is the explicit escape hatch (trusted private network); non-prod never checks', () => {
    const allowed = loadConfig({
      ...production,
      REDIS_URL: 'redis://redis.internal:6379',
      REDIS_ALLOW_INSECURE: 'true',
    });
    expect(allowed.REDIS_ALLOW_INSECURE).toBe(true);
    expect(loadConfig({ ...MINIMAL }).REDIS_ALLOW_INSECURE).toBe(false);
    expect(loadConfig({ ...MINIMAL, REDIS_URL: 'redis://localhost:6379' }).REDIS_URL).toBe(
      'redis://localhost:6379',
    );
    expect(() => loadConfig({ ...MINIMAL, REDIS_ALLOW_INSECURE: 'yes' })).toThrow(
      /REDIS_ALLOW_INSECURE/,
    );
  });

  it('production rejects the .env.example placeholder secret and http/localhost CORS origins', () => {
    const prod = { ...production, REDIS_URL: SECURE_REDIS };
    expect(() =>
      loadConfig({ ...prod, AUTH_SECRET: 'change-me-change-me-change-me-change-me' }),
    ).toThrow(/AUTH_SECRET/);
    expect(() =>
      loadConfig({ ...prod, AUTH_SECRET: 'placeholder-placeholder-placeholder-x' }),
    ).toThrow(/AUTH_SECRET/);
    expect(() => loadConfig({ ...prod, WEB_URL: 'http://localhost:3000' })).toThrow(/CORS_ORIGINS/);
    expect(() => loadConfig({ ...prod, CORS_ORIGINS: 'http://app.orbit.example' })).toThrow(
      /CORS_ORIGINS.*https/,
    );
    expect(() =>
      loadConfig({ ...prod, CORS_ORIGINS: 'https://app.orbit.example, https://127.0.0.1:3000' }),
    ).toThrow(/CORS_ORIGINS/);
    expect(loadConfig({ ...prod, CORS_ORIGINS: 'https://app.orbit.example' }).CORS_ORIGINS).toEqual(
      ['https://app.orbit.example'],
    );
    // prod dışı: yer tutucu ve localhost serbest (yerel geliştirme)
    expect(
      loadConfig({ ...MINIMAL, AUTH_SECRET: 'change-me-change-me-change-me-change-me' }).WEB_URL,
    ).toBe('http://localhost:3000');
  });

  it('DB timeouts default to 5 s / 10 s (api) and are bounded', () => {
    const config = loadConfig({ ...MINIMAL });
    expect(config.DB_STATEMENT_TIMEOUT_MS).toBe(5000);
    expect(config.DB_IDLE_IN_TX_TIMEOUT_MS).toBe(10_000);
    expect(
      loadConfig({ ...MINIMAL, DB_STATEMENT_TIMEOUT_MS: '250', DB_IDLE_IN_TX_TIMEOUT_MS: '60000' }),
    ).toMatchObject({ DB_STATEMENT_TIMEOUT_MS: 250, DB_IDLE_IN_TX_TIMEOUT_MS: 60_000 });
    expect(() => loadConfig({ ...MINIMAL, DB_STATEMENT_TIMEOUT_MS: '50' })).toThrow(
      /DB_STATEMENT_TIMEOUT_MS/,
    );
    expect(() => loadConfig({ ...MINIMAL, DB_IDLE_IN_TX_TIMEOUT_MS: '9999999' })).toThrow(
      /DB_IDLE_IN_TX_TIMEOUT_MS/,
    );
  });
});

/** Tam https production ortamı (A5b): her URL https ve yerel host dışı; `API_PUBLIC_URL` açık. */
const PROD_FULL = {
  DATABASE_URL: APP_URL,
  REDIS_URL: SECURE_REDIS,
  WEB_URL: PROD_WEB,
  API_PUBLIC_URL: PROD_API,
  CORS_ORIGINS: PROD_WEB,
  AUTH_SECRET: SECRET,
  OIDC_ISSUER: 'https://accounts.google.com',
  OIDC_CLIENT_ID: 'cid',
  OIDC_CLIENT_SECRET: 'csecret',
  NODE_ENV: 'production',
};

/**
 * Yerel host biçimleri (A5b BL-141): `localhost`, `*.localhost`, sondaki nokta, `127.0.0.0/8`, `[::1]`, `0.0.0.0`,
 * `[::]`. `new URL('https://[::1]').hostname === '[::1]'` (köşeli parantezli) → `'::1'` karşılaştırması onu kaçırır.
 * A5b security LOW: `localhost.localdomain`, `ip6-localhost`, `ip6-loopback` ve IPv4-compatible `[::127.0.0.1]` de yerel.
 */
const LOCAL_HTTPS_ORIGINS = [
  'https://localhost',
  'https://localhost:3000',
  'https://localhost.',
  'https://app.localhost',
  'https://127.0.0.1:3000',
  'https://127.0.0.2',
  'https://127.1.2.3',
  'https://[::1]:3000',
  'https://0.0.0.0',
  'https://[::]:3000',
  // A5b security LOW: yaygın /etc/hosts yerel adları ve IPv4-compatible loopback (`[::127.0.0.1]` → `[::7f00:1]`)
  'https://localhost.localdomain',
  'https://ip6-localhost',
  'https://ip6-loopback',
  'https://[::127.0.0.1]',
  'https://[::7f00:1]', // aynı adresin kanonik yazımı (CORS_ORIGINS origin biçim kontrolünü geçer)
  // koruma: WHATWG URL bunları 127.0.0.1 / `::ffff:7f00:1`'e normalize eder (bugün de ret)
  'https://[::ffff:7f00:1]',
  'https://0177.0.0.1',
  'https://127.1',
  'https://0x7f.1',
] as const;

describe('BL-141: production URLs must be https and not a local host', () => {
  it('a fully https production environment loads; OIDC_REDIRECT_URI is derived from API_PUBLIC_URL (control)', () => {
    // Act
    const config = loadConfig({ ...PROD_FULL });

    // Assert
    expect({
      WEB_URL: config.WEB_URL,
      API_PUBLIC_URL: config.API_PUBLIC_URL,
      CORS_ORIGINS: config.CORS_ORIGINS,
      OIDC_REDIRECT_URI: config.OIDC_REDIRECT_URI,
    }).toEqual({
      WEB_URL: PROD_WEB,
      API_PUBLIC_URL: PROD_API,
      CORS_ORIGINS: [PROD_WEB],
      OIDC_REDIRECT_URI: `${PROD_API}/auth/oidc/callback`,
    });
  });

  it('production without API_PUBLIC_URL is a boot error naming the variable as mandatory (no silent http://localhost:4000 default)', () => {
    // Arrange
    const withoutApiUrl = Object.fromEntries(
      Object.entries(PROD_FULL).filter(([key]) => key !== 'API_PUBLIC_URL'),
    );

    // Act + Assert
    expect(() => loadConfig(withoutApiUrl)).toThrow(/API_PUBLIC_URL.*zorunlu/);
  });

  it.each([
    'http://localhost:3000',
    'http://app.orbit.example',
    'https://localhost:3000',
    'https://127.0.0.2',
    'https://[::1]:3000',
  ])(
    'production rejects WEB_URL=%s even when CORS_ORIGINS is an explicit https list (login redirect origin)',
    (webUrl) => {
      expect(() => loadConfig({ ...PROD_FULL, WEB_URL: webUrl })).toThrow(/WEB_URL/);
    },
  );

  it.each([
    'http://api.orbit.example',
    'http://localhost:4000',
    'https://localhost:4000',
    'https://api.localhost',
    'https://[::1]:4000',
  ])('production rejects an explicit API_PUBLIC_URL=%s', (apiUrl) => {
    expect(() => loadConfig({ ...PROD_FULL, API_PUBLIC_URL: apiUrl })).toThrow(/API_PUBLIC_URL/);
  });

  it.each([
    'https://localhost/cb',
    'http://api.orbit.example/auth/oidc/callback',
    'https://127.0.0.2/auth/oidc/callback',
    'https://[::1]/auth/oidc/callback',
  ])('production rejects an explicit OIDC_REDIRECT_URI=%s', (redirectUri) => {
    expect(() => loadConfig({ ...PROD_FULL, OIDC_REDIRECT_URI: redirectUri })).toThrow(
      /OIDC_REDIRECT_URI/,
    );
  });

  it.each(LOCAL_HTTPS_ORIGINS)(
    'production rejects the local-host CORS origin %s (every item of CORS_ORIGINS)',
    (origin) => {
      expect(() => loadConfig({ ...PROD_FULL, CORS_ORIGINS: `${PROD_WEB}, ${origin}` })).toThrow(
        /CORS_ORIGINS/,
      );
    },
  );

  // Yerel host kararı `loadConfig` üzerinden sınanır (yardımcının export'u yok — tek tüketici config)
  it.each(LOCAL_HTTPS_ORIGINS)(
    'production rejects the local-host WEB_URL %s even with an explicit public CORS_ORIGINS',
    (webUrl) => {
      expect(() => loadConfig({ ...PROD_FULL, WEB_URL: webUrl })).toThrow(/WEB_URL/);
    },
  );

  it('production accepts the public https origin https://app.orbit.example as CORS_ORIGINS and WEB_URL (control)', () => {
    // Act
    const config = loadConfig({
      ...PROD_FULL,
      WEB_URL: 'https://app.orbit.example',
      CORS_ORIGINS: 'https://app.orbit.example',
    });

    // Assert
    expect({ WEB_URL: config.WEB_URL, CORS_ORIGINS: config.CORS_ORIGINS }).toEqual({
      WEB_URL: 'https://app.orbit.example',
      CORS_ORIGINS: ['https://app.orbit.example'],
    });
  });

  it('outside production http://localhost URLs stay allowed and API_PUBLIC_URL still defaults to http://localhost:4000 with the derived redirect URI (control)', () => {
    // Act
    const config = loadConfig({
      ...MINIMAL,
      WEB_URL: 'http://localhost:3000',
      CORS_ORIGINS: 'http://localhost:3000, https://[::1]:3000, https://127.0.0.2',
    });

    // Assert
    expect({
      API_PUBLIC_URL: config.API_PUBLIC_URL,
      OIDC_REDIRECT_URI: config.OIDC_REDIRECT_URI,
      CORS_ORIGINS: config.CORS_ORIGINS,
    }).toEqual({
      API_PUBLIC_URL: 'http://localhost:4000',
      OIDC_REDIRECT_URI: 'http://localhost:4000/auth/oidc/callback',
      CORS_ORIGINS: ['http://localhost:3000', 'https://[::1]:3000', 'https://127.0.0.2'],
    });
    expect(
      loadConfig({ ...MINIMAL, NODE_ENV: 'test', API_PUBLIC_URL: 'http://127.0.0.1:4000' })
        .OIDC_REDIRECT_URI,
    ).toBe('http://127.0.0.1:4000/auth/oidc/callback');
  });
});

describe('BL-159 (K-43): production TRUST_PROXY rejects "almost everyone" CIDRs', () => {
  /** Taban 0.0.0.0 / :: (her yazımı), v4 önek < 8, v6 önek < 32, IPv4-mapped v6'da (N − 96) < 8. */
  const TOO_WIDE = [
    ['IPv4 half of the internet', '0.0.0.0/1'],
    ['IPv4 base 0.0.0.0 with /8', '0.0.0.0/8'],
    ['IPv4 bare unspecified address', '0.0.0.0'],
    ['IPv6 half of the space', '::/1'],
    ['IPv6 base :: spelled 0:0::', '0:0::/40'],
    ['IPv6 bare unspecified address', '::'],
    ['IPv4 prefix 7 (< 8)', '10.0.0.0/7'],
    ['IPv6 prefix 31 (< 32)', 'fd00::/31'],
    ['IPv4-mapped /96 (= IPv4 /0)', '::ffff:0.0.0.0/96'],
    ['IPv4-mapped /103 (= IPv4 /7)', '::ffff:10.0.0.0/103'],
    ['a wide item after a valid one', '10.0.0.0/8, 0.0.0.0/1'],
    // A5b · BL-194: mapped aralığın IPv4 başı yalnızca `::ffff:<ondalık>.` yazımından okunuyordu; onaltılık / açık /
    // `0::` yazımında octet 0'a düşer, `0.0.0.0` ile `1.0.0.0` aralıkta olmadığından geniş aralık kabul edilirdi
    ['IPv4-mapped hex /97 (= IPv4 128.0.0.0/1)', '::ffff:8000:0/97'],
    ['IPv4-mapped expanded /100', '0:0:0:0:0:ffff:c000:0/100'],
    ['IPv4-mapped 0:: prefix', '0::ffff:128.0.0.0/97'],
    ['IPv4-mapped hex /101 (= 64.0.0.0/5)', '::ffff:4000:0/101'],
    // delta (security): tek sayılı taban — maskelenince 10.0.0.0/7, (10, 11) çifti
    ['IPv4-mapped odd base /103 (= 10.0.0.0/7)', '::ffff:b00:0/103'],
  ] as const;

  /** Gerçek proxy ağları: v4 /8, mapped /104 (= v4 /8; ondalık ve onaltılık yazım), v6 /32, ad kısayolları, tek ip. */
  const PROXY_NETWORKS = [
    '10.0.0.0/8',
    '::ffff:10.0.0.0/104',
    '::ffff:a00:0/104',
    'fd00::/32',
    '2001:db8::/32',
    'loopback',
    'uniquelocal',
    '127.0.0.1',
  ] as const;

  it.each(TOO_WIDE)('production rejects %s (%s), naming TRUST_PROXY', (_label, value) => {
    expect(() => loadConfig({ ...PROD_FULL, TRUST_PROXY: value })).toThrow(/TRUST_PROXY/);
  });

  it.each(PROXY_NETWORKS)('production accepts the proxy network %s (control)', (value) => {
    expect(loadConfig({ ...PROD_FULL, TRUST_PROXY: value }).TRUST_PROXY).toEqual([value]);
  });

  it.each(TOO_WIDE)(
    'outside production %s (%s) is still accepted as before (control)',
    (_label, value) => {
      expect(loadConfig({ ...MINIMAL, TRUST_PROXY: value }).TRUST_PROXY).toEqual(
        value.split(',').map((s) => s.trim()),
      );
    },
  );
});
