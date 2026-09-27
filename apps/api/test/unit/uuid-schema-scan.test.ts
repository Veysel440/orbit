import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import {
  DEFAULT_SKIP_DIRS,
  bareZodUuidHits,
  readSources,
  type ScannedFile,
} from '@orbit/core/testing';
import { describe, expect, it } from 'vitest';

/**
 * A6a · BG-39 (kaynak tarama, K3): modüller uuid'yi yalnızca `@orbit/contracts` `UuidSchema` ile doğrular — çıplak
 * `z.uuid()` harf varyantını geçirir; diff/Set/Map karşılaştırmaları (JS, harf duyarlı) Postgres'ten (`uuid`, harf
 * duyarsız) ayrışır (sahte added+removed, event'te BÜYÜK harfli id, fake ≠ PG).
 *
 * Kapsam: `packages/modules/*` DİNAMİK okunur (mimari review MINOR-2) — M1 ve sonraki modüller listeye yazılmadan
 * taranır. `src/testing/**` DAHİL: fake repo/port'lar üretim sözleşmesinin ikizidir (BG-37). Tarama composition root'ta
 * (api tüm modülleri bağlar; BG-51 yönü). contracts kendi `src`'ini kendi testinde tarar (tek istisna `UuidSchema` tanımı).
 * `apps/api/src` (composition root: plugin/CLI şemaları) de taranır (mimari delta NIT-3). `apps/worker` zarf şemaları
 * kapsam dışı: değerler outbox'un `uuid` sütunlarından gelir (zaten küçük harf).
 */

const repoRoot = join(import.meta.dirname, '..', '..', '..', '..');
const modulesDir = join(repoRoot, 'packages', 'modules');
const moduleNames = readdirSync(modulesDir, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
  // yer tutucu modül dizinleri (henüz `src` yok) atlanır; `src` açıldığı an taramaya girer
  .filter((entry) => existsSync(join(modulesDir, entry.name, 'src')))
  .map((entry) => entry.name);
const SKIP_WITHOUT_TESTING = new Set([...DEFAULT_SKIP_DIRS].filter((dir) => dir !== 'testing'));
const moduleSources = readSources(
  repoRoot,
  moduleNames.map((name) => `packages/modules/${name}/src`),
  { skipDirs: SKIP_WITHOUT_TESTING },
);

describe('modules validate uuids only through UuidSchema (BG-39 source scan)', () => {
  it('positive control: the scanner sees every bare zod uuid form, not comments, fc.uuid, isUuid or UuidSchema', () => {
    // Arrange
    const files: ScannedFile[] = [
      {
        rel: 'packages/modules/x/src/http/routes.ts',
        text: [
          'const P = z.object({ roleId: z.uuid() }).strict();',
          'const Q = z.array(z.string().uuid());',
          '// const R = z.uuid();',
          'const S = isUuid(id) ? fc.uuid() : null;',
          'const T = UuidSchema.optional();',
          'const U = z.string().trim().uuid();',
          'const V = z\n  .uuidv7();',
          'const W = z.guid();',
          "const X = z.string({ message: 'uuid' }).uuid();",
        ].join('\n'),
      },
    ];

    // Act
    const hits = bareZodUuidHits(files);

    // Assert
    const at = (line: number) => `packages/modules/x/src/http/routes.ts:L${line}`;
    expect(hits).toEqual([at(1), at(2), at(6), at(7), at(9), at(10)]);
  });

  it('filter control: every module directory is read, including http, application and testing layers', () => {
    // Arrange / Act
    const read = new Set(moduleSources.map(({ rel }) => rel.split('/')[2]));
    const layers = new Set(moduleSources.map(({ rel }) => rel.split('/')[4]));

    // Assert
    expect([...read].sort()).toEqual([...moduleNames].sort());
    expect(moduleNames).toEqual(expect.arrayContaining(['authz', 'identity']));
    expect([...layers]).toEqual(
      expect.arrayContaining(['application', 'domain', 'http', 'testing']),
    );
  });

  it('real repo: 0 bare zod uuid validators in packages/modules/*/src (testing included)', () => {
    // Arrange / Act
    const offenders = bareZodUuidHits(moduleSources);

    // Assert
    expect(offenders).toEqual([]);
  });
});

describe('apps/api src validates uuids only through UuidSchema (A6a delta, NIT-3)', () => {
  const apiSources = readSources(repoRoot, ['apps/api/src']);

  it('filter control: plugins and cli are read', () => {
    // Arrange / Act
    const dirs = new Set(apiSources.map(({ rel }) => rel.split('/')[3]));

    // Assert
    expect([...dirs]).toEqual(expect.arrayContaining(['plugins', 'cli']));
  });

  it('real repo: 0 bare zod uuid validators in apps/api/src', () => {
    // Arrange / Act / Assert
    expect(bareZodUuidHits(apiSources)).toEqual([]);
  });
});
