import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import { describe, expect, it } from 'vitest';

/**
 * Veri sahipliği (ADR-0001 §5, ADR-0002/0005): identity tablolarına (global tenants/users/user_identities
 * dahil) yalnızca @orbit/identity infrastructure'ı sorgu yazar; diğer modüller identity public API'sini
 * (readPort, users.getDisplayMany…) kullanır. ESLint `files` glob'ları bu makinede (non-ASCII kök yol,
 * Windows) güvenilir eşleşmediği için kural kaynak taramasıyla zorlanır (apps/api migrator taraması gibi).
 */
const FORBIDDEN =
  /\bschema\.(users|tenants|userIdentities|tenantMembers|groups|groupMembers|sessions|apiTokens)\b/;

const repoRoot = join(import.meta.dirname, '..', '..', '..', '..');
const scanRoots = ['apps', 'packages/core', 'packages/contracts', 'packages/modules'];
const exempt = [join('packages', 'modules', 'identity')];

const SKIP_SEGMENTS = new Set(['node_modules', 'dist', 'coverage']);

function tsFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((file) => {
      const segments = relative(repoRoot, file).split(sep);
      // üretilen dizinler (.next, .turbo, …) ve bağımlılıklar taranmaz
      return !segments.some((s) => s.startsWith('.') || SKIP_SEGMENTS.has(s));
    });
}

describe('identity tables are queried only by @orbit/identity', () => {
  it('no other package touches schema.<identity table>', () => {
    const offenders: string[] = [];
    for (const root of scanRoots) {
      for (const file of tsFiles(join(repoRoot, root))) {
        const rel = relative(repoRoot, file);
        if (exempt.some((prefix) => rel.startsWith(prefix))) continue;
        if (FORBIDDEN.test(readFileSync(file, 'utf8'))) offenders.push(rel);
      }
    }
    expect(offenders).toEqual([]);
  });
});
