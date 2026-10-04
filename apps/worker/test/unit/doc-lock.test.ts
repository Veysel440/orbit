import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  REFERENTIAL_CLEANUP_NAME,
  createAuthzConsumers,
  createMemoryCacheStore,
} from '@orbit/authz';
import { createFakeIdentityPort, createFakeIdentityState } from '@orbit/authz/testing';
import { FixedClock, silentLogger } from '@orbit/core';
import { createIdentityReadPort } from '@orbit/identity';
import { describe, expect, it } from 'vitest';

/**
 * A7b · BL-199: modüller arası sözleşmenin belgeleri kodla kilitli. Serbest metin taranmaz — belgelerde işaretli,
 * makinece okunur listeler (`<!-- doc-lock:<ad> … -->` … `<!-- /doc-lock:<ad> -->`, satır başına `` - `öğe` ``) okunur
 * ve kodla İKİ YÖNLÜ karşılaştırılır: belgede olup kodda olmayan da, kodda olup belgede olmayan da kırmızı.
 *  - `referential-cleanup-subscriptions`: `docs/events.md` ve ADR-0004 ↔ `authz.referential-cleanup` `eventTypes`
 *  - `identity-read-port-methods`: M7-authz planı §7.4 ↔ identity `createIdentityReadPort()` ve authz sahte portu
 */
const repoRoot = join(import.meta.dirname, '..', '..', '..', '..');

export interface DocList {
  items: string[];
  /** Aynı ad dosyada kaç kez işaretli (tam 1 olmalı). */
  blocks: number;
}

/** İşaretli listeyi okur; yalnızca blok içindeki `` - `öğe` `` satırları. */
export function readDocList(text: string, name: string): DocList {
  const re = new RegExp(
    `<!-- doc-lock:${name}\\b[^>]*-->([\\s\\S]*?)<!-- /doc-lock:${name} -->`,
    'g',
  );
  const blocks = [...text.matchAll(re)];
  const body = blocks[0]?.[1] ?? '';
  const items = [...body.matchAll(/^- `([^`]+)`\s*$/gm)].map((m) => m[1] ?? '');
  return { items, blocks: blocks.length };
}

/** İki yönlü fark (sıralı). */
export function diffLists(doc: readonly string[], code: readonly string[]) {
  const inCode = new Set(code);
  const inDoc = new Set(doc);
  return {
    onlyInDoc: [...inDoc].filter((x) => !inCode.has(x)).sort(),
    onlyInCode: [...inCode].filter((x) => !inDoc.has(x)).sort(),
  };
}

const read = (rel: string) => readFileSync(join(repoRoot, ...rel.split('/')), 'utf8');

const clock = new FixedClock('2026-10-04T00:00:00.000Z');

function cleanupSubscriptions(): string[] {
  const consumer = createAuthzConsumers({
    cache: createMemoryCacheStore(clock),
    clock,
    log: silentLogger,
    identity: createFakeIdentityPort(createFakeIdentityState()),
  }).find((c) => c.name === REFERENTIAL_CLEANUP_NAME);
  if (!consumer) throw new Error(`${REFERENTIAL_CLEANUP_NAME} yok`);
  return consumer.eventTypes === '*' ? ['*'] : [...consumer.eventTypes];
}

describe('doc-lock helpers (negative controls)', () => {
  it('reads only the marked block, counts blocks, and the diff is two-way', () => {
    const text = [
      '- `outside`',
      '<!-- doc-lock:x — açıklama -->',
      '- `a`',
      '- `b`',
      'serbest metin `c`',
      '<!-- /doc-lock:x -->',
    ].join('\n');
    expect(readDocList(text, 'x')).toEqual({ items: ['a', 'b'], blocks: 1 });
    expect(readDocList(text, 'y')).toEqual({ items: [], blocks: 0 });
    expect(diffLists(['a', 'b'], ['b', 'c'])).toEqual({ onlyInDoc: ['a'], onlyInCode: ['c'] });
  });
});

describe('BL-199: documented cross-module contract matches the code (two-way)', () => {
  it.each(['docs/events.md', 'docs/adr/0004-authz-model.md'])(
    '%s: the marked authz.referential-cleanup subscription list equals the consumer eventTypes',
    (rel) => {
      // Arrange
      const doc = readDocList(read(rel), 'referential-cleanup-subscriptions');

      // Act
      const diff = diffLists(doc.items, cleanupSubscriptions());

      // Assert
      expect({ blocks: doc.blocks, ...diff }).toEqual({ blocks: 1, onlyInDoc: [], onlyInCode: [] });
    },
  );

  it('M7-authz plan §7.4: the marked IdentityReadPort method list equals the identity read port and the authz fake port', () => {
    // Arrange
    const doc = readDocList(read('docs/modules/M7-authz.plan.md'), 'identity-read-port-methods');

    // Act
    const real = diffLists(doc.items, Object.keys(createIdentityReadPort()));
    const fake = diffLists(
      doc.items,
      Object.keys(createFakeIdentityPort(createFakeIdentityState())),
    );

    // Assert
    expect({ blocks: doc.blocks, real, fake }).toEqual({
      blocks: 1,
      real: { onlyInDoc: [], onlyInCode: [] },
      fake: { onlyInDoc: [], onlyInCode: [] },
    });
  });
});
