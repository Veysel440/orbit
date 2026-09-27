import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

/**
 * BL-22 (K-10) + BG-42 — `pnpm db:reset` girişi (kaynak tarama): `src/cli/reset.ts` ince giriştir; DDL ve guard'lar
 * `reset-core.ts` `resetDatabase`'dedir (davranış testi: unit `reset-guard.test.ts`, int `reset.test.ts`). Giriş
 * kendi `DROP SCHEMA`'sını çalıştırmaz (guard'ı atlayan ikinci yol kalmasın), şemayı PUBLIC'e açmaz ve Redis
 * temizliği (`clearOrbitRedisKeys`) guard + reset başarıyla bittikten SONRA çağrılır.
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

  it('clears orbit:* Redis keys only after resetDatabase has run (behind the guard)', () => {
    // Act
    const resetAt = code.search(/\bresetDatabase\(/);
    const clearAt = code.search(/\bclearOrbitRedisKeys\(/);

    // Assert
    expect(resetAt).toBeGreaterThanOrEqual(0);
    expect(clearAt).toBeGreaterThan(resetAt);
  });

  // A5a review (security MEDIUM): REDIS_URL hedefi yerel değilse (TLS/parola/uzak host) temizlik atlanır
  it('checks the Redis target with resetRedisSkipReason(…) before clearOrbitRedisKeys(…)', () => {
    // Act
    const guardAt = code.search(/\bresetRedisSkipReason\(/);
    const clearAt = code.search(/\bclearOrbitRedisKeys\(/);

    // Assert
    expect(guardAt).toBeGreaterThanOrEqual(0);
    expect(clearAt).toBeGreaterThan(guardAt);
  });

  it('bounds every Redis command with a commandTimeout option on the reset client', () => {
    // Act
    const clientOptions = /new Redis\([^)]*\{([\s\S]*?)\}\s*\)/.exec(code)?.[1] ?? '';

    // Assert
    expect(clientOptions).toMatch(/\bconnectTimeout\b/); // pozitif kontrol: seçenek bloğu yakalandı
    expect(clientOptions).toMatch(/\bcommandTimeout\s*:/);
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

/**
 * A5a commit öncesi (kullanıcı): `ioredis` `@orbit/db`'de yalnızca devDependency — `reset.ts` onu statik import ederse
 * prod kurulumunda (`--prod`) K-10 guard mesajı yerine "module not found" ile düşer. Redis istemcisi yalnızca DB reset'i
 * (dolayısıyla guard) geçtikten sonra dinamik import ile yüklenir.
 */
describe('db:reset loads ioredis lazily, after the K-10 guard (source scan)', () => {
  it('has no static ioredis import in reset.ts (positive control: the file imports reset-core)', () => {
    // Assert
    expect(entry).toMatch(/from '\.\/reset-core\.js'/);
    // `import type` derlemede silinir (çalışma anı yüklemesi değil) — yasak olan değer import'u
    expect(entry).not.toMatch(/^import(?!\s+type\b)[^;]*from\s+'ioredis'/m);
  });

  it('dynamically imports ioredis only after assertResetEnv(…) and resetDatabase(…)', () => {
    // Act
    const guardAt = entry.search(/\bassertResetEnv\(/);
    const resetAt = entry.search(/\bresetDatabase\(/);
    const dynamicAt = entry.search(/\bimport\(\s*'ioredis'\s*\)/);

    // Assert
    expect(guardAt).toBeGreaterThanOrEqual(0);
    expect(dynamicAt).toBeGreaterThan(guardAt);
    expect(dynamicAt).toBeGreaterThan(resetAt);
  });
});
