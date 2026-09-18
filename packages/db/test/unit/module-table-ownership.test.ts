import { join, sep } from 'node:path';

import { readSources } from '@orbit/core/testing';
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

/** Tüm kaynak dosyaları bir kez okunur; test dosyaları da tarama kapsamında (sahiplik kuralı testte de geçerli). */
const sources = readSources(repoRoot, scanRoots, {
  skipDirs: new Set(['node_modules', 'dist', 'coverage']),
});

describe('module tables are queried only by their owning module', () => {
  it.each(OWNERSHIP)(
    '$owner tables: no other package touches schema.<table>',
    ({ owner, tables }) => {
      const forbidden = new RegExp(String.raw`\bschema\.(${tables.join('|')})\b`);
      const offenders = sources
        .filter(({ rel }) => !rel.startsWith(owner.split(sep).join('/')))
        .filter(({ text }) => forbidden.test(text))
        .map(({ rel }) => rel);
      expect(offenders).toEqual([]);
    },
    30_000,
  );
});
