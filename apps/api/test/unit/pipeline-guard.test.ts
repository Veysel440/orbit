import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import Fastify, { type FastifyInstance, type FastifyRequest, type RouteOptions } from 'fastify';
import { describe, expect, it } from 'vitest';

import { buildApp } from '../../src/app.js';
import { corsAllowlist } from '../../src/plugins/hardening.js';
import { isPreflightPassthrough } from '../../src/plugins/pipeline.js';
import { createFixture } from './fixture.js';

/**
 * A5b · BL-132 — preflight atlaması (`isPreflightPassthrough`) kimlik/limit/tenant plugin'lerini atlatır. A5b öncesi her
 * `OPTIONS` isteği atlanıyordu: bir modül `OPTIONS` metodlu kendi route'unu eklerse o route kimliksiz ve limitsiz
 * çalışır. Sözleşme:
 *   - `isPreflightPassthrough` `plugins/pipeline.ts`'e taşınır ve daralır: `is404 || (OPTIONS && routeOptions.url === '*')`
 *     (yalnızca @fastify/cors'un catch-all'ı);
 *   - `optionsRouteGuard` (`onRoute`): `OPTIONS` içeren ve `url !== '*'` olan route boot'ta reddedilir; `buildApp` onu
 *     ilk kaydeder (cors'un `OPTIONS *`'ı geçer).
 * Preflight 204 / allowlist dışı OPTIONS 404 sözleşmesi `hardening-headers.test.ts`'te (değişmeden yeşil kalmalı).
 */

const SRC = join(import.meta.dirname, '..', '..', 'src');
const read = (relative: string): string => readFileSync(join(SRC, relative), 'utf8');

const fakeRequest = (input: { method: string; url: string | undefined; is404: boolean }) =>
  ({
    method: input.method,
    is404: input.is404,
    routeOptions: { url: input.url, config: {} },
  }) as unknown as FastifyRequest;

describe('BL-132: an application route may not declare OPTIONS (boot-time guard)', () => {
  it.each([
    ['["GET", "OPTIONS"] on /x', ['GET', 'OPTIONS'] as const, '/x'],
    ['"OPTIONS" on /y', 'OPTIONS' as const, '/y'],
  ])(
    'registering %s makes app.route() or ready() reject with an error naming OPTIONS',
    async (_label, method, url) => {
      // Arrange
      const app = await buildApp({ logger: false });

      // Act
      const boot = async (): Promise<void> => {
        app.route({ method: [...[method].flat()], url, handler: async () => ({ ok: true }) });
        await app.ready();
      };

      // Assert
      try {
        await expect(boot()).rejects.toThrow(/OPTIONS/);
      } finally {
        await app.close().catch(() => undefined);
      }
    },
  );

  it('a full app with the CORS allowlist boots: the @fastify/cors `OPTIONS *` catch-all passes the guard (control)', async () => {
    // Act
    const f = await createFixture({ cors: { origins: ['http://localhost:3000'] } });

    // Assert
    try {
      const preflight = await f.app.inject({
        method: 'OPTIONS',
        url: '/groups',
        headers: { origin: 'http://localhost:3000', 'access-control-request-method': 'POST' },
      });
      expect(preflight.statusCode).toBe(204);
    } finally {
      await f.app.close();
    }
  });

  it('a GET-only route registered after buildApp still boots (control)', async () => {
    // Arrange
    const app = await buildApp({ logger: false });

    // Act
    app.get('/plain', async () => ({ ok: true }));
    await app.ready();

    // Assert
    try {
      expect((await app.inject({ method: 'GET', url: '/plain' })).statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });
});

/**
 * A5b security LOW — `optionsRouteGuard` her `OPTIONS *`'ı geçiriyordu: `isPreflightPassthrough` url'e (`'*'`) baktığı
 * için ikinci bir `OPTIONS *` (ör. host constraint'li) kimlik/limit/tenant görmeden çalışırdı. Sözleşme: yalnızca TEK,
 * `constraints`'siz `OPTIONS *` kabul; ikincisi ya da constraint'lisi boot'ta guard'ın hatasıyla reddedilir. Fastify'ın
 * kendi aynı-route hatası (`FST_ERR_DUPLICATED_ROUTE`, mesajında da "OPTIONS" geçer) guard reddi SAYILMAZ.
 */
const handler = async (): Promise<{ ok: true }> => ({ ok: true });

/** Boot (route kaydı + ready) sonucu: kabul → `null`, ret → hata. */
async function bootError(boot: () => Promise<unknown>): Promise<unknown> {
  return boot().then(
    () => null,
    (error: unknown) => error,
  );
}

function expectGuardRejection(error: unknown): void {
  const summary = error instanceof Error ? `${error.name}: ${error.message}` : 'boot kabul etti';
  expect(error, summary).toBeInstanceOf(Error);
  expect((error as Error).message, summary).toMatch(/OPTIONS/);
  expect((error as { code?: unknown }).code, summary).not.toBe('FST_ERR_DUPLICATED_ROUTE');
}

describe('A5b: only one constraint-free OPTIONS * catch-all may exist (boot-time guard)', () => {
  it('the @fastify/cors catch-all is registered as OPTIONS * without constraints (the one allowed route)', async () => {
    // Arrange — onRoute cors'tan ÖNCE eklenir (buildApp'in guard'ı ile aynı konum)
    const app = Fastify({ logger: false });
    const seen: Array<Pick<RouteOptions, 'method' | 'url' | 'constraints'>> = [];
    app.addHook('onRoute', (route) => {
      seen.push({ method: route.method, url: route.url, constraints: route.constraints });
    });

    // Act
    await app.register(corsAllowlist, { origins: ['http://localhost:3000'] });
    await app.ready();

    // Assert
    try {
      expect(seen).toEqual([{ method: 'OPTIONS', url: '*', constraints: undefined }]);
    } finally {
      await app.close();
    }
  });

  it('a cors app gets a second OPTIONS * with a host constraint: route() or ready() rejects with the guard error', async () => {
    // Arrange
    let built: FastifyInstance | undefined;

    // Act
    const error = await bootError(async () => {
      const f = await createFixture({
        cors: { origins: ['http://localhost:3000'] },
        extendApp: (app) => {
          built = app;
          app.route({
            method: 'OPTIONS',
            url: '*',
            constraints: { host: 'x.example' },
            handler,
          });
        },
      });
      built = f.app;
    });

    // Assert
    try {
      expectGuardRejection(error);
    } finally {
      await built?.close().catch(() => undefined);
    }
  });

  it('a cors-free app accepts a single constraint-free app.options("*") catch-all (control)', async () => {
    // Arrange
    const app = await buildApp({ logger: false });

    // Act
    app.options('*', handler);
    await app.ready();

    // Assert
    try {
      const res = await app.inject({ method: 'OPTIONS', url: '/anything' });
      expect({ status: res.statusCode, body: res.json() }).toEqual({
        status: 200,
        body: { ok: true },
      });
    } finally {
      await app.close();
    }
  });

  it('a cors-free app with app.options("*") rejects a second catch-all app.all("*") with the guard error (not the router duplicate error)', async () => {
    // Arrange
    const app = await buildApp({ logger: false });
    app.options('*', handler);

    // Act
    const error = await bootError(async () => {
      app.all('*', handler);
      await app.ready();
    });

    // Assert
    try {
      expectGuardRejection(error);
    } finally {
      await app.close().catch(() => undefined);
    }
  });

  it('an OPTIONS * with an empty constraints object is rejected too (fail-closed)', async () => {
    // Arrange
    const app = await buildApp({ logger: false });

    // Act
    const error = await bootError(async () => {
      app.route({ method: ['OPTIONS'], url: '*', constraints: {}, handler });
      await app.ready();
    });

    // Assert
    try {
      expectGuardRejection(error);
    } finally {
      await app.close().catch(() => undefined);
    }
  });

  it('a cors-free app rejects even a single OPTIONS * that carries constraints', async () => {
    // Arrange
    const app = await buildApp({ logger: false });

    // Act
    const error = await bootError(async () => {
      app.route({ method: 'OPTIONS', url: '*', constraints: { host: 'x.example' }, handler });
      await app.ready();
    });

    // Assert
    try {
      expectGuardRejection(error);
    } finally {
      await app.close().catch(() => undefined);
    }
  });
});

describe('BL-132: isPreflightPassthrough (plugins/pipeline.ts) only skips 404s and the cors catch-all', () => {
  it('OPTIONS matched to an application route (/x) is NOT a passthrough', () => {
    expect(
      isPreflightPassthrough(fakeRequest({ method: 'OPTIONS', url: '/x', is404: false })),
    ).toBe(false);
  });

  it('OPTIONS matched to the cors catch-all (*) is a passthrough', () => {
    expect(isPreflightPassthrough(fakeRequest({ method: 'OPTIONS', url: '*', is404: false }))).toBe(
      true,
    );
  });

  it('an unknown route (is404) is a passthrough for any method', () => {
    expect(
      isPreflightPassthrough(fakeRequest({ method: 'GET', url: undefined, is404: true })),
    ).toBe(true);
    expect(
      isPreflightPassthrough(fakeRequest({ method: 'OPTIONS', url: undefined, is404: true })),
    ).toBe(true);
  });

  it('a normal GET on a known route is not a passthrough', () => {
    expect(
      isPreflightPassthrough(fakeRequest({ method: 'GET', url: '/groups', is404: false })),
    ).toBe(false);
  });
});

describe('BL-132: source layout (one definition, imported from pipeline.ts)', () => {
  it.each(['plugins/authenticate.ts', 'plugins/rate-limit.ts', 'plugins/tenant-context.ts'])(
    '%s imports isPreflightPassthrough from ./pipeline.js (not ./hardening.js)',
    (file) => {
      // Arrange
      const source = read(file);

      // Assert
      expect(source, file).toMatch(
        /import\s*\{[^}]*\bisPreflightPassthrough\b[^}]*\}\s*from\s*'\.\/pipeline\.js'/,
      );
      expect(source, file).not.toMatch(/from\s*'\.\/hardening\.js'/);
    },
  );

  it('hardening.ts no longer exports isPreflightPassthrough', () => {
    expect(read('plugins/hardening.ts')).not.toMatch(
      /export\s+(async\s+)?function\s+isPreflightPassthrough|export\s*\{[^}]*isPreflightPassthrough/,
    );
  });

  it('buildApp registers optionsRouteGuard before every other plugin', () => {
    // Arrange
    const source = read('app.ts');
    const registrations = [...source.matchAll(/app\.register\((\w+)/g)].map((m) => m[1]);

    // Assert
    expect(registrations[0], registrations.join(' → ')).toBe('optionsRouteGuard');
  });
});
