import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { ForbiddenError } from '@orbit/core';
import { describe, expect, it } from 'vitest';

import {
  assertDevOnlyAllowed,
  assertSeedTokenAllowed,
  createCliContext,
} from '../../src/cli/shared.js';

/**
 * BL-139 (K-11) + BG-14: `createCliContext` seçenek nesnesi alır (`{ provisioning?, devOnly?, env? }`); `devOnly`
 * CLI'ları (seed) production'da `ORBIT_CONFIRM_SEED=yes` olmadan DB'ye BAĞLANMADAN reddeder. `tenant:create` /
 * `tenant:provision` prod'da kullanılır → `devOnly` taşımaz.
 */

/** Geçerli biçimli (orbit_app) ama erişilemeyen DSN: bağlantı denenirse ret hızlı gelmez / guard hatası olmaz. */
const UNREACHABLE_APP_URL = 'postgres://orbit_app:unused@127.0.0.1:1/orbit_dev';

describe('assertDevOnlyAllowed (BL-139 / K-11)', () => {
  it.each([
    ['confirmation missing', undefined],
    ['empty confirmation', ''],
    ['upper-case YES', 'YES'],
    ['numeric 1', '1'],
    ['true', 'true'],
  ])(
    'rejects a dev-only CLI in production (%s) and names ORBIT_CONFIRM_SEED',
    (_label, confirm) => {
      // Act
      const act = (): void =>
        assertDevOnlyAllowed({ NODE_ENV: 'production', ORBIT_CONFIRM_SEED: confirm });

      // Assert
      expect(act).toThrow(/ORBIT_CONFIRM_SEED/);
    },
  );

  it.each([
    ['production confirmed with yes', { NODE_ENV: 'production', ORBIT_CONFIRM_SEED: 'yes' }],
    ['development', { NODE_ENV: 'development' }],
    ['test', { NODE_ENV: 'test' }],
    ['NODE_ENV unset', {}],
    [
      'development with an irrelevant confirmation',
      { NODE_ENV: 'development', ORBIT_CONFIRM_SEED: 'YES' },
    ],
  ])('allows a dev-only CLI (%s)', (_label, env) => {
    // Act
    const act = (): void => assertDevOnlyAllowed(env);

    // Assert
    expect(act).not.toThrow();
  });
});

describe('createCliContext options object (BG-14) with devOnly (BL-139)', () => {
  it('rejects a devOnly context in production without ORBIT_CONFIRM_SEED before opening a DB connection', async () => {
    // Arrange
    const env = { NODE_ENV: 'production', DATABASE_URL: UNREACHABLE_APP_URL };

    // Act — bağlam yanlışlıkla kurulursa kapatılır (sızıntı yok); ret mesajı guard'dan geliyorsa bağlantıdan önce
    const outcome = await createCliContext({ devOnly: true, env }).then(
      async (ctx) => {
        await ctx.close();
        return 'resolved' as const;
      },
      (error: unknown) => error,
    );

    // Assert
    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toMatch(/ORBIT_CONFIRM_SEED/);
  });

  // A5a review (security LOW + arch): onay yalnızca kabuk ortamından — enjekte `env` varken process.env/.env'deki
  // ORBIT_CONFIRM_SEED sızmaz (ör. `.env`'e yazılmış kalıcı onay prod seed'ini açmasın)
  it('ignores ORBIT_CONFIRM_SEED from process.env when an env is injected (confirmation does not leak)', async () => {
    // Arrange
    const previous = process.env['ORBIT_CONFIRM_SEED'];
    process.env['ORBIT_CONFIRM_SEED'] = 'yes';
    const env = { NODE_ENV: 'production', DATABASE_URL: UNREACHABLE_APP_URL };

    try {
      // Act
      const outcome = await createCliContext({ devOnly: true, env }).then(
        async (ctx) => {
          await ctx.close();
          return 'resolved' as const;
        },
        (error: unknown) => error,
      );

      // Assert
      expect(outcome).toBeInstanceOf(ForbiddenError);
      expect((outcome as Error).message).toMatch(/ORBIT_CONFIRM_SEED/);
    } finally {
      if (previous === undefined) delete process.env['ORBIT_CONFIRM_SEED'];
      else process.env['ORBIT_CONFIRM_SEED'] = previous;
    }
  });
});

// A5a review (security LOW): prod'da `--with-token` servis hesabı token'ını stdout'a basar → onay olsa bile ret
describe('assertSeedTokenAllowed', () => {
  it('rejects --with-token in production even when the seed itself is confirmed, with a ForbiddenError naming --with-token', () => {
    // Arrange — onay alanı imzada yok; fazladan alan olarak geçer, kararı değiştirmemeli
    const env = { NODE_ENV: 'production', ORBIT_CONFIRM_SEED: 'yes' };

    // Act
    const act = (): void => assertSeedTokenAllowed(env, true);

    // Assert
    expect(act).toThrow(ForbiddenError);
    expect(act).toThrow(/--with-token/);
  });

  it.each([
    ['production without --with-token', { NODE_ENV: 'production' }, false],
    ['development with --with-token', { NODE_ENV: 'development' }, true],
    ['test with --with-token', { NODE_ENV: 'test' }, true],
    ['NODE_ENV unset with --with-token', {}, true],
  ])('allows %s', (_label, env, withToken) => {
    // Act
    const act = (): void => assertSeedTokenAllowed(env, withToken);

    // Assert
    expect(act).not.toThrow();
  });
});

describe('dev-only CLI wiring (source scan)', () => {
  const cliDir = join(import.meta.dirname, '..', '..', 'src', 'cli');

  it('db:seed opens its context with devOnly: true', () => {
    // Arrange
    const seed = readFileSync(join(cliDir, 'seed.ts'), 'utf8');

    // Assert
    expect(seed).toMatch(/\bcreateCliContext\(\s*\{[^}]*\bdevOnly:\s*true\b/);
  });

  it('db:seed checks --with-token with assertSeedTokenAllowed(…) before createCliContext(…)', () => {
    // Arrange
    const seed = readFileSync(join(cliDir, 'seed.ts'), 'utf8');

    // Act
    const guardAt = seed.search(/\bassertSeedTokenAllowed\(/);
    const contextAt = seed.search(/\bcreateCliContext\(/);

    // Assert
    expect(guardAt).toBeGreaterThanOrEqual(0);
    expect(contextAt).toBeGreaterThan(guardAt);
  });

  // A5a delta (arch MINOR): kabukta NODE_ENV yokken `.env` production diyorsa token'ı yalnızca ikinci kontrol durdurur
  it('db:seed re-checks --with-token against ctx.env (NODE_ENV incl. .env) after createCliContext(…)', () => {
    // Arrange
    const seed = readFileSync(join(cliDir, 'seed.ts'), 'utf8');

    // Act
    const contextAt = seed.search(/\bcreateCliContext\(/);
    const recheckAt = seed.search(/\bassertSeedTokenAllowed\(\s*ctx\.env\b/);

    // Assert
    expect(contextAt).toBeGreaterThanOrEqual(0);
    expect(recheckAt).toBeGreaterThan(contextAt);
  });

  it('createCliContext evaluates the dev-only confirmation before .env is loaded', () => {
    // Arrange
    const shared = readFileSync(join(cliDir, 'shared.ts'), 'utf8');
    const body =
      /export async function createCliContext\([\s\S]*?\{([\s\S]*?)\n\}/.exec(shared)?.[1] ?? '';

    // Act — `.env` yükleme noktaları: doğrudan `loadDotEnv(` ya da onu çağıran `loadCliEnv(`
    const guardAt = body.search(/\b(?:assertDevOnlyAllowed\(|ORBIT_CONFIRM_SEED\b)/);
    const dotenvAt = body.search(/\b(?:loadDotEnv|loadCliEnv)\(/);

    // Assert
    expect(guardAt).toBeGreaterThanOrEqual(0);
    expect(dotenvAt).toBeGreaterThan(guardAt);
  });

  it('tenant:create / tenant:provision do not mark their context devOnly (they run in production)', () => {
    // Arrange
    const tenant = readFileSync(join(cliDir, 'tenant.ts'), 'utf8');

    // Assert
    expect(tenant).toMatch(/\bcreateCliContext\(/); // pozitif kontrol
    expect(tenant).not.toMatch(/\bdevOnly\b/);
  });
});
