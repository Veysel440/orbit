import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

/**
 * BL-22 (K-10) — `pnpm db:reset` girişi (kaynak tarama): `src/cli/reset.ts` ince giriştir; DDL ve guard'lar
 * `reset-core.ts` `resetDatabase`'dedir (davranış testi: unit `reset-guard.test.ts`, int `reset.test.ts`). Giriş
 * kendi `DROP SCHEMA`'sını çalıştırmaz (guard'ı atlayan ikinci yol kalmasın) ve şemayı PUBLIC'e açmaz.
 */
const cliDir = join(import.meta.dirname, '..', '..', 'src', 'cli');
const entry = readFileSync(join(cliDir, 'reset.ts'), 'utf8');

/** Yorumlar atılır: açıklama metnindeki `DROP SCHEMA` / çağrı adları kuralı yanıltmasın. */
function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

describe('db:reset entry delegates to reset-core (source scan)', () => {
  const code = stripComments(entry);

  it('reads a non-empty entry file (positive control)', () => {
    // Assert
    expect(code).toContain('import');
  });

  it('runs the reset only through resetDatabase(…) from reset-core', () => {
    // Assert
    expect(code).toMatch(/from '\.\/reset-core\.js'/);
    expect(code).toMatch(/\bresetDatabase\(/);
  });

  it('does not execute its own DROP SCHEMA nor grant schema public to PUBLIC', () => {
    // Assert
    expect(code).not.toMatch(/DROP SCHEMA/i);
    expect(code).not.toMatch(/TO PUBLIC/i);
  });

  // A5a review (security LOW + arch): `.env`'deki ORBIT_CONFIRM_RESET onay sayılmaz — değer kabuk ortamından,
  // `loadDotEnv()` process.env'i doldurmadan ÖNCE okunur
  it('reads ORBIT_CONFIRM_RESET from the shell environment before loadDotEnv() fills process.env', () => {
    // Act
    const confirmAt = code.search(/\bORBIT_CONFIRM_RESET\b/);
    const dotenvAt = code.search(/\bloadDotEnv\(/);

    // Assert
    expect(confirmAt).toBeGreaterThanOrEqual(0);
    if (dotenvAt !== -1) expect(confirmAt).toBeLessThan(dotenvAt);
  });
});
