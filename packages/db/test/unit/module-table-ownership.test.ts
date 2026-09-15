import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import { describe, expect, it } from 'vitest';

/**
 * Veri sahipliği (ADR-0001 §5, ADR-0002/0004/0005): bir modülün tablolarına yalnızca o modülün
 * infrastructure'ı sorgu yazar; diğer modüller public API'yi (identity.readPort, authz.can…) kullanır.
 * ESLint `files` glob'ları bu makinede (non-ASCII kök yol, Windows) güvenilir eşleşmediği için kural
 * kaynak taramasıyla zorlanır (apps/api migrator taraması gibi). Yeni modül = yeni satır.
 */
const OWNERSHIP: ReadonlyArray<{ owner: string; tables: readonly string[] }> = [
  {
    owner: join('packages', 'modules', 'identity'),
    tables: [
      'users',
      'tenants',
      'userIdentities',
      'tenantMembers',
      'groups',
      'groupMembers',
      'sessions',
      'apiTokens',
    ],
  },
  {
    owner: join('packages', 'modules', 'authz'),
    tables: [
      'projectRoles',
      'projectRoleActors',
      'permissionSchemes',
      'permissionGrants',
      'projectPermissionSchemes',
    ],
  },
];

const repoRoot = join(import.meta.dirname, '..', '..', '..', '..');
const scanRoots = ['apps', 'packages/core', 'packages/contracts', 'packages/modules'];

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

/** Tüm kaynak dosyaları bir kez okunur (iki sahiplik satırı için iki tarama yapılmaz; yavaş diskte timeout olmasın). */
const sources: Array<{ rel: string; text: string }> = scanRoots.flatMap((root) =>
  tsFiles(join(repoRoot, root)).map((file) => ({
    rel: relative(repoRoot, file),
    text: readFileSync(file, 'utf8'),
  })),
);

describe('module tables are queried only by their owning module', () => {
  it.each(OWNERSHIP)(
    '$owner tables: no other package touches schema.<table>',
    ({ owner, tables }) => {
      const forbidden = new RegExp(String.raw`\bschema\.(${tables.join('|')})\b`);
      const offenders = sources
        .filter(({ rel }) => !rel.startsWith(owner))
        .filter(({ text }) => forbidden.test(text))
        .map(({ rel }) => rel);
      expect(offenders).toEqual([]);
    },
    30_000,
  );
});
