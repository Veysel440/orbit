import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

/**
 * A5a review (security LOW + db Düşük-1) — `resetDatabase` hedef kontrolü ile yıkıcı DDL aynı transaction'dadır
 * (kaynak tarama): `sql.begin(async (tx) => { SET LOCAL lock_timeout …; SELECT pg_catalog.current_database(); guard;
 * DROP/CREATE/GRANT })`. Böylece kontrol ile DROP arasında hedef değişemez (tek oturum, tek tx), `current_database`
 * şema yolundaki bir gölge fonksiyonla değiştirilemez (`pg_catalog.` nitelikli) ve açık oturumların kilidi reset'i
 * sonsuza dek bekletmez (`lock_timeout`). Davranış: `test/integration/reset.test.ts` (kilit tutan oturum).
 */
const source = readFileSync(
  join(import.meta.dirname, '..', '..', 'src', 'cli', 'reset-core.ts'),
  'utf8',
);

function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

/** `export async function resetDatabase(` gövdesi: satır başındaki ilk `}`'ye kadar. */
function resetDatabaseBody(text: string): string | null {
  return /export async function resetDatabase\([\s\S]*?\{([\s\S]*?)\n\}/.exec(text)?.[1] ?? null;
}

/** `begin(` çağrısının argüman bloğu (parantez dengesiyle); yoksa null. */
function beginBlock(body: string): { block: string; end: number } | null {
  const start = body.search(/\.begin\(/);
  if (start === -1) return null;
  const open = body.indexOf('(', start);
  let depth = 0;
  for (let i = open; i < body.length; i += 1) {
    if (body[i] === '(') depth += 1;
    else if (body[i] === ')') {
      depth -= 1;
      if (depth === 0) return { block: body.slice(open, i + 1), end: i + 1 };
    }
  }
  return null;
}

describe('resetDatabase: target check and destructive DDL in one transaction (source scan)', () => {
  const body = resetDatabaseBody(stripComments(source)) ?? '';

  it('finds the resetDatabase body with its DROP SCHEMA (positive control)', () => {
    // Assert
    expect(body).toMatch(/DROP SCHEMA public CASCADE/);
  });

  it('runs pg_catalog.current_database(), the name guard and DROP SCHEMA inside the same begin( block', () => {
    // Act
    const tx = beginBlock(body);

    // Assert
    expect(tx).not.toBeNull();
    expect(tx?.block).toMatch(/pg_catalog\.current_database\(\)/);
    expect(tx?.block).toMatch(/\bassertResetDatabase\(/);
    expect(tx?.block).toMatch(/DROP SCHEMA public CASCADE/);
  });

  it('sets a transaction-local lock_timeout inside that block before the DROP', () => {
    // Act
    const block = beginBlock(body)?.block ?? '';
    const lockAt = block.search(/SET LOCAL lock_timeout/);
    const dropAt = block.search(/DROP SCHEMA/);

    // Assert
    expect(lockAt).toBeGreaterThanOrEqual(0);
    expect(dropAt).toBeGreaterThan(lockAt);
  });

  // A5a commit öncesi (kullanıcı): "DROP SCHEMA" log satırı artık tx commit'lendikten SONRA basılır (kilit zaman
  // aşımında şema yerindeyken basılmasın) — bu yüzden tx dışında yasak olan metin değil, DROP'u YÜRÜTEN `unsafe(` çağrısı.
  it('executes DROP SCHEMA only inside the transaction block, logs it after the block, and applies migrations after it', () => {
    // Act
    const tx = beginBlock(body);
    const outside = tx ? body.replace(tx.block, '') : body;
    const executedDrop = /\.unsafe\(\s*['"`][^'"`]*DROP SCHEMA/;
    const logAt = body.search(/\blog\.info\([^)]*DROP SCHEMA/);
    const migrateAt = body.search(/\bmigrateUp\(/);

    // Assert
    expect(tx).not.toBeNull();
    expect(tx?.block).toMatch(executedDrop);
    expect(outside).not.toMatch(executedDrop);
    expect(tx?.block).not.toMatch(/\blog\.info\(/);
    expect(logAt).toBeGreaterThan(tx?.end ?? Number.POSITIVE_INFINITY);
    expect(migrateAt).toBeGreaterThan(logAt);
  });
});
