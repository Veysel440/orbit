import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { readSources, stripComments, type ScannedFile } from '@orbit/core/testing';
import { describe, expect, it } from 'vitest';

/**
 * A6a · BG-32 (kaynak tarama): koşul bayt ölçüsü (`encode(JSON.stringify(…))`) authz üretim kodunda YOK — tek tanım
 * `@orbit/contracts` `conditionByteLength` (contracts kendi `src`'inde "tam 1" kuralını kendi testinde doğrular:
 * `packages/contracts/test/unit/condition-byte-length-scan.test.ts`). Bu dosya yalnızca kendi paketini tarar (mimari
 * review MINOR-3: tüketen paket sağlayanın dosya düzenine bağlanmaz). `src/testing/**` ve test oracle'ı kapsam dışı.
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

const repoRoot = join(import.meta.dirname, '..', '..', '..', '..', '..', '..');
const authzSources = readSources(repoRoot, ['packages/modules/authz/src']);

describe('authz production code has no own condition byte measure (BG-32 source scan)', () => {
  it('positive control: the scanner sees TextEncoder().encode(JSON.stringify( and utf8.encode(JSON.stringify(, not comments', () => {
    // Arrange
    const files: ScannedFile[] = [
      {
        rel: 'packages/modules/authz/src/domain/x.ts',
        text: [
          'const a = new TextEncoder().encode(JSON.stringify(c)).length;',
          'const b = utf8.encode(\n  JSON.stringify(c),\n).length;',
          '// const c = utf8.encode(JSON.stringify(c)).length;',
          'const d = JSON.stringify(c).length;',
        ].join('\n'),
      },
    ];

    // Act / Assert
    expect(hits(files)).toEqual([
      'packages/modules/authz/src/domain/x.ts:L1',
      'packages/modules/authz/src/domain/x.ts:L2',
    ]);
  });

  it('filter control: authz src (domain/scheme.ts) is read; the test oracle matches but is out of scope', () => {
    // Arrange
    const oracleRel = 'packages/modules/authz/test/unit/condition-bytes.ts';
    const oracle: ScannedFile = {
      rel: oracleRel,
      text: readFileSync(join(repoRoot, ...oracleRel.split('/')), 'utf8'),
    };

    // Act
    const scopedRels = authzSources.map(({ rel }) => rel);

    // Assert
    expect(hits([oracle])).toHaveLength(1);
    expect(scopedRels).toContain('packages/modules/authz/src/domain/scheme.ts');
    expect(scopedRels).not.toContain(oracleRel);
    expect(scopedRels.filter((rel) => rel.includes('/testing/'))).toEqual([]);
  });

  it('real repo: 0 encode(JSON.stringify( in authz production src (domain uses contracts conditionByteLength)', () => {
    // Arrange / Act / Assert
    expect(hits(authzSources)).toEqual([]);
  });
});
