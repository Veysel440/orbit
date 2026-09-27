import { join } from 'node:path';

import { readSources, stripComments, type ScannedFile } from '@orbit/core/testing';
import { describe, expect, it } from 'vitest';

/**
 * A6a · BG-32 (kaynak tarama): koşul bayt ölçüsü contracts `src`'inde TEK yerde — `conditionByteLength` (şema
 * `superRefine`'i ve authz domain `conditionBytes` onu çağırır). Tüketen paketler kendi `src`'lerinde 0 kopya kuralını
 * kendi testlerinde doğrular (authz `test/unit/domain/condition-bytes-scan.test.ts`).
 */
const ENCODE_JSON_RE = /\bencode\s*\(\s*JSON\s*\.\s*stringify\s*\(/g;

function hits(files: readonly ScannedFile[]): string[] {
  return files.flatMap(({ rel, text }) => {
    const code = stripComments(text);
    return [...code.matchAll(ENCODE_JSON_RE)].map(
      (m) => `${rel}:L${code.slice(0, m.index).split('\n').length}`,
    );
  });
}

const repoRoot = join(import.meta.dirname, '..', '..', '..', '..');
const contractsSources = readSources(repoRoot, ['packages/contracts/src']);

describe('contracts implements the condition byte measure exactly once (BG-32 source scan)', () => {
  it('positive control: the scanner sees encode(JSON.stringify( across lines, not in comments', () => {
    // Arrange
    const files: ScannedFile[] = [
      {
        rel: 'packages/contracts/src/x.ts',
        text: [
          'const a = utf8.encode(JSON.stringify(c)).length;',
          '// const b = utf8.encode(JSON.stringify(c)).length;',
          'const c = new TextEncoder().encode(\n  JSON.stringify(c),\n).length;',
        ].join('\n'),
      },
    ];

    // Act / Assert
    expect(hits(files)).toEqual([
      'packages/contracts/src/x.ts:L1',
      'packages/contracts/src/x.ts:L3',
    ]);
  });

  it('real repo: exactly one encode(JSON.stringify( in contracts src', () => {
    // Arrange / Act
    const found = hits(contractsSources);

    // Assert
    expect(contractsSources.length).toBeGreaterThanOrEqual(5);
    expect(found).toHaveLength(1);
  });
});
