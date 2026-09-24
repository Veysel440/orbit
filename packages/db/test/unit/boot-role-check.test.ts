import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { readSources } from '@orbit/core/testing';
import { describe, expect, it } from 'vitest';

/**
 * BL-23 — her composition root / CLI girişi `createDb(...)` sonrasında `assertAppRole(db)` çağırır: rol denetimi
 * tembel kalmasın (yalnızca `withTenant` içinde), `db.db`/`db.sql` yolları (relay, seed, boot doğrulaması) yanlış
 * DSN'de (superuser/BYPASSRLS) ilk tenant sorgusunu beklemeden dursun. Davranış: test/integration/assert-app-role.test.ts.
 * Kaynak tarama (no-raw-db kalıbı): dosya var + `createDb(` sonrasında `assertAppRole(` çağrısı.
 */
export const BOOT_ENTRYPOINTS: readonly string[] = [
  'apps/api/src/server.ts',
  'apps/worker/src/main.ts',
  'apps/api/src/cli/shared.ts',
];

const CREATE_DB_RE = /\bcreateDb\s*\(/;
const ASSERT_ROLE_RE = /\bassertAppRole\s*\(/;

/** `createDb(` var ve ondan SONRA `assertAppRole(` çağrısı var mı. */
export function assertsRoleAfterCreateDb(text: string): boolean {
  const created = CREATE_DB_RE.exec(text);
  if (!created) return false;
  return ASSERT_ROLE_RE.test(text.slice(created.index));
}

const repoRoot = join(import.meta.dirname, '..', '..', '..', '..');

describe('boot entrypoints check the DB role right after createDb (source scan, BL-23)', () => {
  it('negative control: missing call, call only before createDb, and no createDb are all rejected; call after createDb passes', () => {
    // Arrange
    const cases = {
      missing: 'const db = createDb({ url });\nawait assertSessionTimeouts(db.sql, t);',
      before: 'await assertAppRole(other);\nconst db = createDb({ url });',
      noCreate: 'await assertAppRole(db);',
      ok: 'const db = createDb({ url });\nawait assertAppRole(db);',
    };

    // Act
    const result = Object.fromEntries(
      Object.entries(cases).map(([k, text]) => [k, assertsRoleAfterCreateDb(text)]),
    );

    // Assert
    expect(result).toEqual({ missing: false, before: false, noCreate: false, ok: true });
  });

  it('BOOT_ENTRYPOINTS equals every apps/*/src file that calls createDb( (a new composition root cannot be missed)', () => {
    // Arrange
    const sources = readSources(repoRoot, ['apps']);

    // Act
    const creating = sources
      .filter(({ text }) => CREATE_DB_RE.test(text))
      .map(({ rel }) => rel)
      .sort();

    // Assert
    expect(sources.length).toBeGreaterThan(20);
    expect(creating).toEqual([...BOOT_ENTRYPOINTS].sort());
  });

  it.each(BOOT_ENTRYPOINTS)('%s exists and calls assertAppRole( after createDb(', (rel) => {
    // Arrange
    const file = join(repoRoot, ...rel.split('/'));
    expect(existsSync(file), `${rel} yok — BOOT_ENTRYPOINTS'i güncelle`).toBe(true);
    const text = readFileSync(file, 'utf8');

    // Act
    const ok = assertsRoleAfterCreateDb(text);

    // Assert
    expect(CREATE_DB_RE.test(text), `${rel}: createDb( yok`).toBe(true);
    expect(ok, `${rel}: createDb( sonrasında assertAppRole( çağrısı yok`).toBe(true);
  });
});
