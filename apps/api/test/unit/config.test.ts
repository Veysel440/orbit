import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, expectTypeOf, it } from 'vitest';

import { type ApiConfig, apiEnvObject, loadConfig } from '../../src/config.js';

const APP_URL = 'postgresql://orbit_app:orbit_app@localhost:5433/orbit_dev';
const MIGRATOR_URL = 'postgresql://orbit_migrator:orbit_migrator@localhost:5433/orbit_dev';
const SECRET = 'a'.repeat(32);
const REDIS = 'redis://localhost:6379';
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
      REDIS_URL: REDIS,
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
      REDIS_URL: REDIS,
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
