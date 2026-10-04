import { join } from 'node:path';

import { readSources, stripComments, type ScannedFile } from '@orbit/core/testing';
import { describe, expect, it } from 'vitest';

/**
 * A7b (architect delta NIT-2): `DbInstant` markası "uygulama saati kalıntı sınırı olamaz" sözünü taşır — sınır yalnızca
 * DB'den (`dbInstant(col)`) gelir. Kaçış kapısı `asDbInstant(…)` yalnızca sahte / test kodunda; üretim kaynağında (test
 * ve `src/testing` dizinleri tarama dışı) tanım dosyası dışında çağrı yok.
 */
const AS_DB_INSTANT_RE = /\basDbInstant\s*\(/;
const DEFINITION = 'packages/core/src/clock.ts';

export function findAsDbInstantOffenders(sources: readonly ScannedFile[]): string[] {
  return sources
    .filter(({ rel }) => rel !== DEFINITION)
    .filter(({ text }) => AS_DB_INSTANT_RE.test(stripComments(text)))
    .map(({ rel }) => rel);
}

const repoRoot = join(import.meta.dirname, '..', '..', '..', '..');

describe('asDbInstant is never called from production sources (source scan)', () => {
  it('flags a production call; the definition file and comments pass (negative control)', () => {
    const sources: ScannedFile[] = [
      {
        rel: 'packages/modules/fake/src/application/x.ts',
        text: 'const b = asDbInstant(clock.now().toISOString());',
      },
      { rel: DEFINITION, text: 'export function asDbInstant(value: string) { return value; }' },
      { rel: 'packages/modules/fake/src/y.ts', text: '// asDbInstant(…) yalnızca testte' },
    ];
    expect(findAsDbInstantOffenders(sources)).toEqual([
      'packages/modules/fake/src/application/x.ts',
    ]);
  });

  it('apps/* and packages/* production sources do not call asDbInstant', () => {
    const sources = readSources(repoRoot, ['apps', 'packages']);
    expect(sources.length).toBeGreaterThan(50);
    expect(sources.some(({ rel }) => rel === DEFINITION)).toBe(true); // tarama tanımı görüyor (pozitif kontrol)
    expect(findAsDbInstantOffenders(sources)).toEqual([]);
  });
});
