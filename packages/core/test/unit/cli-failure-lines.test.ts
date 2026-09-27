import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { cliFailureLines, describeError } from '../../src/index.js';

/**
 * BL-162 (K-46): CLI `fail()` çıktısı varsayılan olarak MASKELİ tek satırdır — `${prefix} HATA: ${describeError(e)}`
 * (sürücü metni / bağlı değerler yok). Tam hata (stack dahil) yalnızca `ORBIT_CLI_DEBUG=1` ile ek satır(lar) olarak
 * stderr'e yazılır. Kaynak taraması: api ve db CLI'larının `fail()`'i bu yardımcıyı kullanır, `error.message` basmaz.
 */

// Maskeleme değerden bağımsız; yer tutucu içeren değer commit-guard'ın secret taramasına takılmaz (BG-58).
const SECRET = 'change-me-secret';

/** drizzle-orm/errors.js `DrizzleQueryError` ile birebir: mesajda `params:` satırı + enumerable `params` alanı. */
class DrizzleQueryError extends Error {
  query: string;
  params: unknown[];
  constructor(query: string, params: unknown[], cause?: unknown) {
    super(`Failed query: ${query}\nparams: ${params}`);
    this.query = query;
    this.params = params;
    this.cause = cause;
  }
}

/** postgres.js `PostgresError` şekli: SQLSTATE `code`. */
class PostgresError extends Error {
  code?: string;
}

function drizzleFailure(): DrizzleQueryError {
  const pg = Object.assign(new PostgresError('duplicate key value violates unique constraint'), {
    code: '23505',
  });
  return new DrizzleQueryError('select id from users where email = $1', [SECRET, 42], pg);
}

/** Seed/tenant CLI'ında sık görülen biçim: kendi mesajı zararsız, sürücü hatası `cause` zincirinde. */
function wrappedFailure(): Error {
  return new Error('seed failed', { cause: drizzleFailure() });
}

describe('cliFailureLines (BL-162 / K-46)', () => {
  it.each([
    ['driver error with params in message and field', drizzleFailure],
    ['wrapper whose cause chain carries the driver error', wrappedFailure],
  ])('prints a single masked describeError line by default (%s)', (_label, make) => {
    // Arrange
    const error = make();

    // Act
    const out = cliFailureLines('[db]', error, {});

    // Assert
    expect(out).toEqual({ stderr: [`[db] HATA: ${describeError(error)}`] });
    expect(out.stderr.join('\n')).not.toContain(SECRET);
  });

  it('masks a thrown non-Error value (raw string) by default', () => {
    // Arrange
    const thrown = `password=${SECRET}`;

    // Act
    const out = cliFailureLines('[api]', thrown, {});

    // Assert
    expect(out).toEqual({ stderr: [`[api] HATA: ${describeError(thrown)}`] });
    expect(out.stderr.join('\n')).not.toContain(SECRET);
  });

  it('with ORBIT_CLI_DEBUG=1 keeps the masked line first and appends the full error including stack and bound values', () => {
    // Arrange
    const error = drizzleFailure();
    const firstFrame = (error.stack ?? '').split('\n').find((l) => l.trim().startsWith('at '));

    // Act
    const out = cliFailureLines('[db]', error, { ORBIT_CLI_DEBUG: '1' });

    // Assert
    const extra = out.stderr.slice(1).join('\n');
    expect(out.stderr[0]).toBe(`[db] HATA: ${describeError(error)}`);
    expect(out.stderr.length).toBeGreaterThanOrEqual(2);
    expect(extra).toContain(SECRET);
    expect(firstFrame).toBeDefined();
    expect(extra).toContain((firstFrame ?? '').trim());
  });

  it.each([
    ['true', 'true'],
    ['yes', 'yes'],
    ['0', '0'],
    ['empty', ''],
  ])('does not treat ORBIT_CLI_DEBUG=%s as debug (only the exact value 1)', (_label, value) => {
    // Arrange
    const error = drizzleFailure();

    // Act
    const out = cliFailureLines('[db]', error, { ORBIT_CLI_DEBUG: value });

    // Assert
    expect(out).toEqual({ stderr: [`[db] HATA: ${describeError(error)}`] });
  });
});

describe('CLI fail() uses cliFailureLines (source scan)', () => {
  const repoRoot = join(import.meta.dirname, '..', '..', '..', '..');
  const targets = [{ rel: 'apps/api/src/cli/shared.ts' }, { rel: 'packages/db/src/cli/shared.ts' }];

  /** `export function fail(` gövdesi: imzadan sonraki ilk satır başı `}`'ye kadar. */
  function failBody(text: string): string | null {
    const match = /export function fail\([^)]*\)[^{]*\{([\s\S]*?)\n\}/.exec(text);
    return match?.[1] ?? null;
  }

  it.each(targets)('$rel declares fail() (positive control)', ({ rel }) => {
    // Arrange
    const text = readFileSync(join(repoRoot, ...rel.split('/')), 'utf8');

    // Assert
    expect(failBody(text)).not.toBeNull();
  });

  it.each(targets)(
    '$rel fail() builds its output with cliFailureLines(…) and never prints error.message',
    ({ rel }) => {
      // Arrange
      const text = readFileSync(join(repoRoot, ...rel.split('/')), 'utf8');

      // Act
      const body = failBody(text) ?? '';

      // Assert
      expect(body).toMatch(/\bcliFailureLines\(/);
      expect(body).not.toMatch(/\.message\b/);
      expect(text).not.toMatch(/error instanceof Error \? error\.message/);
    },
  );
});
